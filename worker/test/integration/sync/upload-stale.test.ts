// The phone dead-man switch: one `hc_upload_stale` alert and card for a paired
// phone that has gone quiet, closed again when it uploads, is revoked or is
// gone. Real workerd, real D1; Trello is the in-memory stub from `helpers.ts`.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { deviceSubject, uploadSubject } from "../../../src/db/repos/alerts.ts";
import { setSettings } from "../../../src/db/settings.ts";
import { openParkedAlert } from "../../../src/sync/alerts.ts";
import { checkUploadStale } from "../../../src/sync/upload-stale.ts";
import { resetDb } from "../db/helpers.ts";
import { seedDevice } from "../hc/helpers.ts";

import { clock, stubUpstreams, syncCtx, syncRepos } from "./helpers.ts";

beforeEach(resetDb);

const HOUR = 3600;
const NAME = "Example phone";

async function setup() {
  const time = clock();
  const ctx = syncCtx({ now: time.now, trello: true });
  const repos = syncRepos(ctx);
  const upstreams = stubUpstreams({});
  const deviceId = await seedDevice(repos, NAME);
  return { time, ctx, repos, upstreams, deps: upstreams.deps, deviceId };
}

async function setLastUpload(deviceId: string, at: number | null): Promise<void> {
  await env.DB.prepare("UPDATE devices SET last_upload_at = ? WHERE id = ?")
    .bind(at, deviceId)
    .run();
}

function completed(calls: readonly { method: string }[]): number {
  return calls.filter((call) => call.method === "PUT").length;
}

describe("checkUploadStale", () => {
  it("says nothing for a phone that uploaded inside the limit", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 47 * HOUR);

    await checkUploadStale(h.ctx, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(h.upstreams.trelloCards).toStrictEqual([]);
  });

  it("opens one alert and one card, naming the phone and the hours, and not twice", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 49 * HOUR);

    await checkUploadStale(h.ctx, h.deps);
    h.time.advance(600);
    await checkUploadStale(h.ctx, h.deps);

    const open = await h.repos.alerts.listOpen();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      kind: "hc_upload_stale",
      subject: uploadSubject(h.deviceId),
      reason_code: "hc_upload_stale",
      trello_card_id: "card-1",
    });
    expect(h.upstreams.trelloCards).toHaveLength(1);
    const card = h.upstreams.trelloCards[0];
    expect(card?.name).toBe(`No uploads from ${NAME} for over 48 hours`);
    expect(card?.desc).toContain("(hc_upload_stale)");
    expect(card?.desc).not.toContain(h.deviceId);
    expect(completed(h.upstreams.trelloCalls)).toBe(0);
  });

  it("resolves the alert and completes the card once the phone uploads again", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 49 * HOUR);
    await checkUploadStale(h.ctx, h.deps);

    h.time.advance(600);
    await setLastUpload(h.deviceId, h.time.now());
    await checkUploadStale(h.ctx, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(completed(h.upstreams.trelloCalls)).toBe(1);
    expect(h.upstreams.trelloCards).toHaveLength(1);
  });

  it("respects a lowered hc_upload_stale_hours setting", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 2 * HOUR);

    await checkUploadStale(h.ctx, h.deps);
    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);

    await setSettings(h.ctx, { hc_upload_stale_hours: 1 });
    await checkUploadStale(h.ctx, h.deps);

    const open = await h.repos.alerts.listOpen();
    expect(open).toHaveLength(1);
    expect(open[0]?.subject).toBe(uploadSubject(h.deviceId));
    expect(h.upstreams.trelloCards[0]?.name).toBe(`No uploads from ${NAME} for over 1 hour`);
  });

  it("never measures a phone that has not uploaded at all", async () => {
    const h = await setup();
    // Paired a week ago, no upload ever: there is no "since" to measure from.
    h.time.advance(7 * 24 * HOUR);

    await checkUploadStale(h.ctx, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(h.upstreams.trelloCards).toStrictEqual([]);
  });

  it("closes the alert of a phone that was revoked", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 49 * HOUR);
    await checkUploadStale(h.ctx, h.deps);
    await expect(h.repos.alerts.listOpen()).resolves.toHaveLength(1);

    await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?")
      .bind(h.time.now(), h.deviceId)
      .run();
    h.time.advance(600);
    await checkUploadStale(h.ctx, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(completed(h.upstreams.trelloCalls)).toBe(1);
  });

  it("does not open an alert for a phone that is already revoked", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 49 * HOUR);
    await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?")
      .bind(h.time.now(), h.deviceId)
      .run();

    await checkUploadStale(h.ctx, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
  });

  it("closes the alert of a phone whose row is gone", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 49 * HOUR);
    await checkUploadStale(h.ctx, h.deps);
    await expect(h.repos.alerts.listOpen()).resolves.toHaveLength(1);

    await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(h.deviceId).run();
    h.time.advance(600);
    await checkUploadStale(h.ctx, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(completed(h.upstreams.trelloCalls)).toBe(1);
  });

  it("leaves a parked-uploads alert on the same phone alone, and the two coexist", async () => {
    const h = await setup();
    await setLastUpload(h.deviceId, h.time.now() - 49 * HOUR);
    await openParkedAlert(h.ctx, h.deviceId, "apply_gave_up", h.deps);

    await checkUploadStale(h.ctx, h.deps);

    const open = await h.repos.alerts.listOpen();
    expect(open).toHaveLength(2);
    expect(open.find((alert) => alert.kind === "hc_parked")?.subject).toBe(
      deviceSubject(h.deviceId),
    );
    expect(open.find((alert) => alert.kind === "hc_upload_stale")?.subject).toBe(
      uploadSubject(h.deviceId),
    );

    // Fresh again: only the upload alert closes; the parked one stays open.
    await setLastUpload(h.deviceId, h.time.now());
    h.time.advance(600);
    await checkUploadStale(h.ctx, h.deps);

    const after = await h.repos.alerts.listOpen();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ kind: "hc_parked", subject: deviceSubject(h.deviceId) });
  });
});
