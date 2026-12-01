/**
`mail_rejections`: inbound mail the email handler refused, counted per reason.

Three rows at most, whatever an unauthenticated sender does: a reason, how many,
and when the last one was. Nothing about the mail itself. What it answers is
"was mail being refused while a portal sign-in waited for its code" (see
`noteCodeMissed` in `worker/src/sync/alerts.ts`).
*/

import { all, run } from "../client.ts";

import type { Ctx } from "../client.ts";

/** Why the handler refused a message. The `mail_rejections.reason` CHECK. */
export type MailRejectReason = "too_large" | "parse_failed" | "not_allowed";

export function makeMailRejectionsRepo(ctx: Ctx) {
  return {
    /** Count one refused message. One statement, one row per reason. */
    async record(reason: MailRejectReason): Promise<void> {
      const now = ctx.now();
      await run(
        ctx.db
          .prepare(
            `INSERT INTO mail_rejections (reason, count, last_at) VALUES (?, 1, ?)
             ON CONFLICT (reason) DO UPDATE
               SET count = mail_rejections.count + 1, last_at = excluded.last_at`,
          )
          .bind(reason, now),
      );
    },

    /** The reasons mail was refused for at or after `at`, most recent first. */
    async since(at: number): Promise<MailRejectReason[]> {
      const rows = await all<{ reason: MailRejectReason }>(
        ctx.db
          .prepare("SELECT reason FROM mail_rejections WHERE last_at >= ? ORDER BY last_at DESC")
          .bind(at),
      );
      return rows.map((row) => row.reason);
    },
  };
}
