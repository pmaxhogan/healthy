/**
The phone dead-man switch: a paired phone that has not uploaded for longer than
the `hc_upload_stale_hours` setting (default 48) gets one `hc_upload_stale`
alert, subject `upload:<deviceId>`, with a Trello card that carries the name the
owner gave the phone and nothing else about it.

Checked on the ten-minute cron, which is also what resolves it: the first tick
after the phone uploads again closes the alert and completes the card, so the
ingest route (a security boundary, `worker/src/ingest/route.ts`) is not touched.

What it does not catch: a phone that has never uploaded at all (there is no
"since" to measure from; the Phone page shows it), and a phone that uploads but
whose uploads cannot be applied (that is `hc_parked`, or `hc_stuck`). A revoked
or wiped phone has its alert closed rather than left to go stale. The setting
is long by default because a phone that is off or travelling is normal.

Cost: one settings read and one batch of two reads every ten minutes; an alert
write only when something changes. Never throws into the cron.
*/

import { batch } from "../db/client.ts";
import { uploadSubject } from "../db/repos/alerts.ts";
import { getSetting } from "../db/settings.ts";
import { errorFields } from "../lib/log.ts";

import { openSilenceAlert, resolveSilenceAlert } from "./alerts.ts";

import type { Ctx } from "../db/client.ts";
import type { SyncDeps } from "./deps.ts";

interface DeviceUploadRow {
  id: string;
  last_upload_at: number | null;
  revoked_at: number | null;
}

/** Open, or close, each phone's upload alert to match its last upload. Never throws. */
export async function checkUploadStale(ctx: Ctx, deps: SyncDeps = {}): Promise<void> {
  try {
    const limitSeconds = (await getSetting(ctx, "hc_upload_stale_hours")) * 3600;
    const [devices, open] = await batch<Record<string, unknown>>(ctx.db, [
      ctx.db.prepare("SELECT id, last_upload_at, revoked_at FROM devices"),
      ctx.db.prepare(
        "SELECT subject FROM alerts WHERE kind = 'hc_upload_stale' AND resolved_at IS NULL",
      ),
    ]);
    const openSubjects = new Set((open ?? []).map((row) => String(row.subject)));
    const now = ctx.now();
    const rows = (devices ?? []) as unknown as DeviceUploadRow[];
    for (const device of rows) {
      const subject = uploadSubject(device.id);
      const isOpen = openSubjects.delete(subject);
      const stale =
        device.revoked_at === null &&
        device.last_upload_at !== null &&
        now - device.last_upload_at > limitSeconds;
      if (stale && !isOpen) {
        ctx.log.warn("hc.upload_stale", {
          deviceId: device.id,
          hours: Math.floor((now - (device.last_upload_at ?? now)) / 3600),
        });
        await openSilenceAlert(ctx, subject, "hc_upload_stale", "hc_upload_stale", deps);
      } else if (!stale && isOpen) {
        await resolveSilenceAlert(ctx, subject, "hc_upload_stale", deps);
      }
    }
    // What is left belongs to a phone that no longer exists.
    for (const subject of openSubjects) {
      await resolveSilenceAlert(ctx, subject, "hc_upload_stale", deps);
    }
  } catch (error) {
    ctx.log.warn("hc.upload_stale_check_failed", errorFields(error));
  }
}
