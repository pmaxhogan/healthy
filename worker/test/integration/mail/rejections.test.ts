// Rejected inbound mail is counted by reason, and a portal sign-in whose code
// never came uses that count to open the `mail_rejected` alert. Real workerd,
// real D1; Trello is the in-memory stub from the sync helpers.

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { handleInboundEmail } from "../../../src/mail/handler.ts";
import {
  MAIL_ALERT_QUIET_SECONDS,
  expireMailAlert,
  noteCodeMissed,
  noteCodeReceived,
} from "../../../src/sync/alerts.ts";
import { resetDb, testRepos } from "../db/helpers.ts";
import { clock, stubUpstreams, syncCtx, syncRepos, T0 } from "../sync/helpers.ts";

import { fakeEmail, handlerEnv, randomDataKey } from "./helpers.ts";

beforeEach(async () => {
  await resetDb();
  await env.DB.prepare("DELETE FROM mail_rejections").run();
});

const DATA_KEY = randomDataKey();
const ENV = handlerEnv(DATA_KEY);

const SPAM_EMAIL = [
  "From: Prizes <prizes@not-allowed.example.net>",
  "To: 2fa@healthy.example.test",
  "Subject: Your claim code",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Your claim code is 555000.",
].join("\r\n");

const GMAIL_VERIFY_EMAIL = [
  "From: Gmail Team <forwarding-noreply@google.com>",
  "To: 2fa@healthy.example.test",
  "Subject: Gmail Forwarding Confirmation",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Confirmation Code: 123456789",
].join("\r\n");

async function run(message: ForwardableEmailMessage): Promise<void> {
  const ctx = createExecutionContext();
  await handleInboundEmail(message, ENV, ctx);
  await waitOnExecutionContext(ctx);
}

interface RejectionRow {
  reason: string;
  count: number;
  last_at: number;
}

async function rejectionRows(): Promise<RejectionRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT reason, count, last_at FROM mail_rejections ORDER BY reason",
  ).all<RejectionRow>();
  return results;
}

describe("the email handler counts what it refuses", () => {
  it("counts a sender that is not allowed", async () => {
    const before = Math.floor(Date.now() / 1000);
    const { message, rejections } = fakeEmail(SPAM_EMAIL, {
      from: "prizes@not-allowed.example.net",
    });

    await run(message);
    await run(fakeEmail(SPAM_EMAIL, { from: "prizes@not-allowed.example.net" }).message);

    expect(rejections).toStrictEqual(["not allowed"]);
    const rows = await rejectionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "not_allowed", count: 2 });
    expect(rows[0]?.last_at).toBeGreaterThanOrEqual(before);
  });

  it("counts an oversize message", async () => {
    const { message, rejections } = fakeEmail(SPAM_EMAIL, { rawSizeOverride: 2_000_000 });

    await run(message);

    expect(rejections).toStrictEqual(["message too large"]);
    const rows = await rejectionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "too_large", count: 1 });
    expect(rows[0]?.last_at).toBeGreaterThan(0);
  });

  it("counts a message that cannot be parsed", async () => {
    // A body whose stream errors cannot be read, so the parse step fails.
    const { message, rejections } = fakeEmail(SPAM_EMAIL);
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("unreadable"));
      },
    });
    Object.defineProperty(message, "raw", { value: failing });

    await run(message);

    expect(rejections).toStrictEqual(["could not parse message"]);
    const rows = await rejectionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "parse_failed", count: 1 });
  });

  it("keeps one row per reason", async () => {
    await run(fakeEmail(SPAM_EMAIL, { rawSizeOverride: 2_000_000 }).message);
    await run(fakeEmail(SPAM_EMAIL, { from: "prizes@not-allowed.example.net" }).message);
    await run(fakeEmail(SPAM_EMAIL, { rawSizeOverride: 2_000_000 }).message);

    const rows = await rejectionRows();
    expect(rows.map((row) => [row.reason, row.count])).toStrictEqual([
      ["not_allowed", 1],
      ["too_large", 2],
    ]);
  });

  it("counts nothing for accepted mail", async () => {
    const { message, rejections } = fakeEmail(GMAIL_VERIFY_EMAIL, {
      from: "forwarding-noreply@google.com",
    });

    await run(message);

    expect(rejections).toStrictEqual([]);
    await expect(testRepos({ dataKey: DATA_KEY }).mailInbox.listRecent(10)).resolves.toHaveLength(
      1,
    );
    await expect(rejectionRows()).resolves.toStrictEqual([]);
  });

  it("does not count a message the handler accepted after refusing another", async () => {
    await run(fakeEmail(SPAM_EMAIL, { from: "prizes@not-allowed.example.net" }).message);
    await run(fakeEmail(GMAIL_VERIFY_EMAIL, { from: "forwarding-noreply@google.com" }).message);

    const rows = await rejectionRows();
    expect(rows.map((row) => [row.reason, row.count])).toStrictEqual([["not_allowed", 1]]);
  });
});

function setup() {
  const time = clock();
  const ctx = syncCtx({ now: time.now, trello: true });
  const upstreams = stubUpstreams({});
  return { time, ctx, repos: syncRepos(ctx), upstreams, deps: upstreams.deps };
}

describe("a sign-in whose code never came", () => {
  it("opens one mail_rejected alert when mail was refused at or after the code was sent", async () => {
    const h = setup();
    await h.repos.mailRejections.record("not_allowed");

    // Exactly at the instant the code was sent counts ...
    await noteCodeMissed(h.ctx, T0, h.deps);
    // ... and asking again opens nothing new.
    await noteCodeMissed(h.ctx, T0 - 60, h.deps);

    const open = await h.repos.alerts.listOpen();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      kind: "mail_rejected",
      subject: "mail",
      reason_code: "mail_not_allowed",
      trello_card_id: "card-1",
    });
    expect(h.upstreams.trelloCards).toHaveLength(1);
    const card = h.upstreams.trelloCards[0];
    expect(card?.name).toBe("A verification code may have been refused by Healthy's mail intake");
    expect(card?.desc).toContain("(mail_not_allowed)");
    expect(card?.desc).toContain("https://healthy.example.test");
  });

  it("opens nothing when the only refusal is older than the code", async () => {
    const h = setup();
    await h.repos.mailRejections.record("not_allowed");

    await noteCodeMissed(h.ctx, T0 + 1, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(h.upstreams.trelloCards).toStrictEqual([]);
  });

  it("opens nothing when no mail was refused", async () => {
    const h = setup();

    await noteCodeMissed(h.ctx, 0, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
  });

  it("names the most recent reason", async () => {
    const h = setup();
    await h.repos.mailRejections.record("too_large");
    h.time.advance(30);
    await h.repos.mailRejections.record("parse_failed");

    await noteCodeMissed(h.ctx, T0, h.deps);

    const open = await h.repos.alerts.listOpen();
    expect(open[0]).toMatchObject({ kind: "mail_rejected", reason_code: "mail_parse_failed" });
  });

  it("is resolved, and its card completed, when a code is received", async () => {
    const h = setup();
    await h.repos.mailRejections.record("not_allowed");
    await noteCodeMissed(h.ctx, T0, h.deps);
    await expect(h.repos.alerts.listOpen()).resolves.toHaveLength(1);

    await noteCodeReceived(h.ctx, h.deps);

    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(h.upstreams.trelloCalls.filter((call) => call.method === "PUT")).toHaveLength(1);
  });

  it("never names a health system on the card", async () => {
    const h = setup();
    await h.repos.mailRejections.record("not_allowed");
    await noteCodeMissed(h.ctx, T0, h.deps);

    const card = h.upstreams.trelloCards[0];
    const text = `${card?.name ?? ""}\n${card?.desc ?? ""}`;
    expect(text).not.toMatch(/example (health|clinic|hospital)/iu);
    expect(text).not.toMatch(/@|mychart/iu);
  });

  it("is opened end to end from a real refusal in the handler", async () => {
    const h = setup();
    const sentAt = Math.floor(Date.now() / 1000) - 5;
    await run(fakeEmail(SPAM_EMAIL, { from: "prizes@not-allowed.example.net" }).message);

    await noteCodeMissed(h.ctx, sentAt, h.deps);

    const open = await h.repos.alerts.listOpen();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "mail_rejected", reason_code: "mail_not_allowed" });
  });
});

describe("a mail_rejected alert left open", () => {
  it("closes itself after a day with no further refusal, and not while mail is still refused", async () => {
    const h = setup();
    await h.repos.mailRejections.record("not_allowed");
    await noteCodeMissed(h.ctx, T0, h.deps);

    // Half a day on, with another refusal: still open.
    h.time.advance(MAIL_ALERT_QUIET_SECONDS / 2);
    await h.repos.mailRejections.record("not_allowed");
    h.time.advance(MAIL_ALERT_QUIET_SECONDS / 2 + 60);
    await expireMailAlert(h.ctx, h.deps);
    await expect(h.repos.alerts.listOpen()).resolves.toHaveLength(1);

    // A quiet day after the last refusal: closed, card completed.
    h.time.advance(MAIL_ALERT_QUIET_SECONDS);
    await expireMailAlert(h.ctx, h.deps);
    await expect(h.repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(h.upstreams.trelloCalls.some((call) => call.method === "PUT")).toBe(true);
  });
});
