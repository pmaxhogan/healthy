/**
`portal_document_files` and `portal_document_file_chunks` (migration 0029): the
file behind a patient-portal document, fetched on demand by the MCP tool
`get_portal_document_content` and sealed, so it is fetched once.

### One fetch at a time

Before any portal request the caller takes a claim (`claim`): an atomic upsert
that only succeeds on a row that is absent, failed long enough ago, or held by
a claim old enough to have been abandoned. A client reading an eleven-page scan
page by page in parallel therefore starts one download, and the other calls are
told a fetch is in progress. The claim is released by `store` (state `stored`)
or `fail` (state `failed`, with a stable code); a claim whose holder died is
taken over after {@link CLAIM_STALE_SECONDS}.

### Every byte, and never every copy at once

D1 holds at most 2,000,000 bytes in one value and, since 2026-11, fails a query
whose result is over 50 MB. So a file is cut into {@link CHUNK_BYTES}-byte
slices; each slice is base64'd and sealed on its own (a full one pads to a
1 MiB bucket and seals to about 1.4 MB), and a few slices go per batch
({@link CHUNKS_PER_BATCH}), so neither a write nor a read holds more than a few
sealed pieces besides the file itself. The row's state only becomes `stored`,
with its `size` and `chunks`, in the last batch: a reader never sees a file with
a piece missing, and a write cut short leaves a claim that is taken over later.
Reading back fills one array of the stored `size`, a window of chunks at a time.

### A failure is remembered, briefly

A fetch that did not work is kept as `failed` with its stable code for
{@link FAILURE_MEMORY_SECONDS}, during which the tool answers with it instead
of asking the portal again. Nothing about the document is stored for it.
*/

import { base64ToBytes, bytesToBase64 } from "../../lib/base64.ts";
import { all, batch, one, run } from "../client.ts";
import { aadFor, open, seal } from "../crypto.ts";

import type { Ctx } from "../client.ts";

/**
Bytes of the file per stored chunk: 576 KiB, whose base64 (786,432 characters,
the same piece `portal-message-attachments.ts` stores) fills a 1 MiB padding
bucket with its length prefix and seals to about 1.4 MB.
*/
const CHUNK_BYTES = 589_824;

/** Chunks written per batch, and read per query: about 5.6 MB of sealed text each. */
const CHUNKS_PER_BATCH = 4;

/** How long a failed fetch is answered from memory before the portal is asked again. */
export const FAILURE_MEMORY_SECONDS = 5 * 60;

/** How long a claim may be held before another call may take it over. */
const CLAIM_STALE_SECONDS = 3 * 60;

/** What is stored about one document's file. Bookkeeping only. */
export type DocumentFileHeader =
  | {
      state: "stored";
      size: number;
      chunks: number;
      fetchedAt: number;
      /** Unix seconds after which the file is fetched again; null: kept for good. */
      expiresAt: number | null;
    }
  | { state: "failed"; errorCode: string; attemptedAt: number }
  | { state: "fetching"; claimedAt: number };

interface FileRow {
  state: "fetching" | "stored" | "failed";
  error_code: string | null;
  size: number;
  chunks: number;
  claimed_at: number | null;
  attempted_at: number;
  fetched_at: number | null;
  expires_at: number | null;
}

const chunkAad = (healthSystemId: string, key: string, seq: number): string =>
  aadFor("portal_document_file_chunks", "data_enc", `${healthSystemId}:${key}:${String(seq)}`);

/** How many chunks a file of `size` bytes is stored in. An empty file is one empty chunk. */
function chunkCount(size: number): number {
  return Math.max(1, Math.ceil(size / CHUNK_BYTES));
}

export function makePortalDocumentFilesRepo(ctx: Ctx) {
  const header = async (
    healthSystemId: string,
    key: string,
  ): Promise<DocumentFileHeader | null> => {
    const row = await one<FileRow>(
      ctx.db
        .prepare(
          `SELECT state, error_code, size, chunks, claimed_at, attempted_at, fetched_at,
                  expires_at
             FROM portal_document_files WHERE health_system_id = ? AND document_key = ?`,
        )
        .bind(healthSystemId, key),
    );
    if (row === null) return null;
    switch (row.state) {
      case "stored": {
        return {
          state: "stored",
          size: row.size,
          chunks: row.chunks,
          fetchedAt: row.fetched_at ?? row.attempted_at,
          expiresAt: row.expires_at,
        };
      }
      case "failed": {
        return { state: "failed", errorCode: row.error_code ?? "", attemptedAt: row.attempted_at };
      }
      case "fetching": {
        return { state: "fetching", claimedAt: row.claimed_at ?? row.attempted_at };
      }
    }
  };

  return {
    header,

    /**
    Take the fetch for one document. True: this call holds it and must end it
    with `store` or `fail`. False: a file is stored (and not expired), or
    another call holds a live claim. Whether a remembered failure should be answered instead is the
    caller's decision, made before (`portal-document-fetch.ts`). Clears any
    chunks a claim that died left behind.
    */
    async claim(healthSystemId: string, key: string, claimedAt: number): Promise<boolean> {
      const { changes } = await run(
        ctx.db
          .prepare(
            `INSERT INTO portal_document_files
               (health_system_id, document_key, state, error_code, size, chunks, claimed_at,
                attempted_at, fetched_at)
             VALUES (?, ?, 'fetching', NULL, 0, 0, ?, ?, NULL)
             ON CONFLICT (health_system_id, document_key) DO UPDATE SET
               state = 'fetching',
               error_code = NULL,
               size = 0,
               chunks = 0,
               claimed_at = excluded.claimed_at,
               attempted_at = excluded.attempted_at,
               fetched_at = NULL,
               expires_at = NULL
             WHERE portal_document_files.state = 'failed'
                OR (portal_document_files.state = 'fetching'
                    AND portal_document_files.claimed_at <= ?)
                OR (portal_document_files.state = 'stored'
                    AND portal_document_files.expires_at IS NOT NULL
                    AND portal_document_files.expires_at <= ?)`,
          )
          .bind(
            healthSystemId,
            key,
            claimedAt,
            claimedAt,
            claimedAt - CLAIM_STALE_SECONDS,
            claimedAt,
          ),
      );
      if (changes === 0) return false;
      await run(
        ctx.db
          .prepare(
            `DELETE FROM portal_document_file_chunks
              WHERE health_system_id = ? AND document_key = ?`,
          )
          .bind(healthSystemId, key),
      );
      return true;
    },

    /**
    Seal and store a fetched file under the claim taken at `claimedAt`, every
    byte, a few chunks per batch, the row marked stored last. Every chunk write
    is itself guarded on the claim, so a holder that stalled past
    `CLAIM_STALE_SECONDS` and lost its claim writes nothing over the newer
    holder's file. False when the claim was lost: nothing is marked stored.
    `expiresAt` gives the file a life (a web page served at a download URL is
    not trusted for good); without it the file is kept.
    */
    async store(
      healthSystemId: string,
      key: string,
      claimedAt: number,
      bytes: Uint8Array,
      expiresAt: number | null = null,
    ): Promise<{ stored: boolean; chunks: number }> {
      const chunks = chunkCount(bytes.length);
      let pending: D1PreparedStatement[] = [];
      for (let seq = 0; seq < chunks; seq++) {
        const slice = bytes.subarray(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES);
        const sealed = await seal(
          ctx.env,
          bytesToBase64(slice),
          chunkAad(healthSystemId, key, seq),
          {
            pad: true,
          },
        );
        pending.push(
          ctx.db
            .prepare(
              `INSERT OR REPLACE INTO portal_document_file_chunks
                 (health_system_id, document_key, seq, data_enc)
               SELECT ?, ?, ?, ?
                WHERE EXISTS (SELECT 1 FROM portal_document_files
                               WHERE health_system_id = ? AND document_key = ?
                                 AND state = 'fetching' AND claimed_at = ?)`,
            )
            .bind(healthSystemId, key, seq, sealed, healthSystemId, key, claimedAt),
        );
        if (!(pending.length >= CHUNKS_PER_BATCH && seq < chunks - 1)) {
          continue;
        }

        await batch(ctx.db, pending);
        pending = [];
      }
      const now = ctx.now();
      pending.push(
        ctx.db
          .prepare(
            `UPDATE portal_document_files
                SET state = 'stored', error_code = NULL, size = ?, chunks = ?, claimed_at = NULL,
                    fetched_at = ?, expires_at = ?
              WHERE health_system_id = ? AND document_key = ?
                AND state = 'fetching' AND claimed_at = ?`,
          )
          .bind(bytes.length, chunks, now, expiresAt, healthSystemId, key, claimedAt),
      );
      await batch(ctx.db, pending);
      const after = await header(healthSystemId, key);
      return { stored: after?.state === "stored" && after.size === bytes.length, chunks };
    },

    /**
    The newest failure of any document of this health system since `since`
    whose code is one of `codes` (a failure of the portal or the session, not
    of one document), or null.
    */
    async recentFailure(
      healthSystemId: string,
      since: number,
      codes: readonly string[],
    ): Promise<{ errorCode: string; attemptedAt: number } | null> {
      if (codes.length === 0) return null;
      const row = await one<{ error_code: string; attempted_at: number }>(
        ctx.db
          .prepare(
            `SELECT error_code, attempted_at FROM portal_document_files
              WHERE health_system_id = ? AND state = 'failed' AND attempted_at > ?
                AND error_code IN (${codes.map(() => "?").join(", ")})
              ORDER BY attempted_at DESC LIMIT 1`,
          )
          .bind(healthSystemId, since, ...codes),
      );
      return row === null ? null : { errorCode: row.error_code, attemptedAt: row.attempted_at };
    },

    /** End a claim with a failure. Never touches a stored file; clears any partial chunks. */
    async fail(
      healthSystemId: string,
      key: string,
      claimedAt: number,
      errorCode: string,
    ): Promise<void> {
      await batch(ctx.db, [
        ctx.db
          .prepare(
            `UPDATE portal_document_files
                SET state = 'failed', error_code = ?, claimed_at = NULL, attempted_at = ?
              WHERE health_system_id = ? AND document_key = ?
                AND state = 'fetching' AND claimed_at = ?`,
          )
          .bind(errorCode, ctx.now(), healthSystemId, key, claimedAt),
        ctx.db
          .prepare(
            `DELETE FROM portal_document_file_chunks
              WHERE health_system_id = ? AND document_key = ?
                AND NOT EXISTS (SELECT 1 FROM portal_document_files f
                                 WHERE f.health_system_id = ? AND f.document_key = ?
                                   AND f.state = 'stored')`,
          )
          .bind(healthSystemId, key, healthSystemId, key),
      ]);
    },

    /** Forget every fetched document file of one health system (its delete path). */
    async clearHealthSystem(healthSystemId: string): Promise<void> {
      await batch(ctx.db, [
        ctx.db
          .prepare("DELETE FROM portal_document_file_chunks WHERE health_system_id = ?")
          .bind(healthSystemId),
        ctx.db
          .prepare("DELETE FROM portal_document_files WHERE health_system_id = ?")
          .bind(healthSystemId),
      ]);
    },

    /**
    One stored file's bytes, every chunk in order, or null when it is not stored
    or a chunk is missing (written in the row's own batch, so that is damage).
    Read a window of chunks at a time into one array of the stored size.
    */
    async content(healthSystemId: string, key: string): Promise<Uint8Array | null> {
      const head = await header(healthSystemId, key);
      if (head?.state !== "stored" || head.chunks !== chunkCount(head.size)) return null;
      const out = new Uint8Array(head.size);
      for (let from = 0; from < head.chunks; from += CHUNKS_PER_BATCH) {
        const rows = await all<{ seq: number; data_enc: string }>(
          ctx.db
            .prepare(
              `SELECT seq, data_enc FROM portal_document_file_chunks
                WHERE health_system_id = ? AND document_key = ? AND seq >= ? AND seq < ?
                ORDER BY seq`,
            )
            .bind(healthSystemId, key, from, from + CHUNKS_PER_BATCH),
        );
        const expected = Math.min(CHUNKS_PER_BATCH, head.chunks - from);
        if (rows.length !== expected) return null;
        for (const [index, row] of rows.entries()) {
          const seq = from + index;
          if (row.seq !== seq) return null;
          const piece = base64ToBytes(
            await open(ctx.env, row.data_enc, chunkAad(healthSystemId, key, seq)),
          );
          const offset = seq * CHUNK_BYTES;
          if (piece.length !== Math.min(CHUNK_BYTES, out.length - offset)) return null;
          out.set(piece, offset);
        }
      }
      return out;
    },
  };
}
