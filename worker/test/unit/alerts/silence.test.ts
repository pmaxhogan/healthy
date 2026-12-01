import { describe, expect, it } from "vitest";

import { buildSilenceCard } from "../../../src/alerts/silence.ts";

// Privacy: synthetic names and a bare path on a reserved host only.
const PAGE_URL = "https://healthy.example.test/phone";
const OCCURRED_AT = new Date("2026-09-21T21:34:56.000Z");

function cron(reasonCode: string, schedule = "hourly") {
  return buildSilenceCard({
    kind: "cron_stale",
    schedule,
    reasonCode,
    thresholdHours: 3,
    occurredAt: OCCURRED_AT,
    pageUrl: PAGE_URL,
  });
}

describe("buildSilenceCard: cron_stale", () => {
  it("says a schedule that never started has stopped running", () => {
    const card = cron("cron_not_firing");

    expect(card.title).toBe("Healthy's hourly sync has stopped running");
    expect(card.description).toContain("has not started for more than 3 hours");
    expect(card.description).toContain("(cron_not_firing)");
    expect(card.description).toContain("2026-09-21 21:34 UTC");
    expect(card.description).toContain(PAGE_URL);
    expect(card.description).toMatch(/3\. Done/u);
  });

  it("says a schedule that starts but never ends keeps being cut off", () => {
    const card = cron("cron_not_finishing");

    expect(card.title).toBe("Healthy's hourly sync keeps being cut off");
    expect(card.description).toContain("started three times in a row without finishing");
    expect(card.description).toContain("(cron_not_finishing)");
    expect(card.description).not.toContain("has not started");
  });

  it("names each schedule, and falls back for an unknown one", () => {
    expect(cron("cron_not_firing", "full_refresh").title).toContain("four-hourly full refresh");
    expect(cron("cron_not_firing", "portal_keepalive").title).toContain(
      "ten-minute portal keepalive",
    );
    expect(cron("cron_not_firing", "something_new").title).toContain("a scheduled job");
  });

  it("uses the singular for one hour", () => {
    const card = buildSilenceCard({
      kind: "cron_stale",
      schedule: "hourly",
      reasonCode: "cron_not_firing",
      thresholdHours: 1,
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    });

    expect(card.description).toContain("more than 1 hour ");
  });
});

function upload(deviceName: string, thresholdHours: number) {
  return buildSilenceCard({
    kind: "hc_upload_stale",
    deviceName,
    thresholdHours,
    occurredAt: OCCURRED_AT,
    pageUrl: PAGE_URL,
  });
}

describe("buildSilenceCard: hc_upload_stale", () => {
  it("names the phone and the threshold", () => {
    const card = upload("Example phone", 48);

    expect(card.title).toBe("No uploads from Example phone for over 48 hours");
    expect(card.description).toContain("Example phone has not uploaded");
    expect(card.description).toContain("(hc_upload_stale)");
    expect(card.description).toContain("hc_upload_stale_hours");
    expect(card.description).toContain("2026-09-21 21:34 UTC");
    expect(card.description).toContain(PAGE_URL);
  });

  it("states the threshold it was given", () => {
    expect(upload("Example phone", 72).title).toBe(
      "No uploads from Example phone for over 72 hours",
    );
    expect(upload("Example phone", 1).title).toBe("No uploads from Example phone for over 1 hour");
  });

  it("clamps a very long device name", () => {
    const card = upload("x".repeat(2000), 48);

    expect(card.title.length).toBeLessThan(140);
    expect(card.description).not.toContain("x".repeat(100));
    expect(card.description).toContain("hc_upload_stale_hours");
  });
});

describe("buildSilenceCard: mail_rejected", () => {
  it("names the reason code and never a health system", () => {
    const card = buildSilenceCard({
      kind: "mail_rejected",
      reasonCode: "mail_not_allowed",
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    });

    expect(card.title).toBe("A verification code may have been refused by Healthy's mail intake");
    expect(card.description).toContain("(mail_not_allowed)");
    expect(card.description).toContain("mail_sender_allowlist");
    expect(card.description).toContain("2026-09-21 21:34 UTC");
    expect(card.description).toContain(PAGE_URL);
  });
});

describe("buildSilenceCard: hc_stuck", () => {
  it("names the phone and says nothing was lost", () => {
    const card = buildSilenceCard({
      kind: "hc_stuck",
      deviceName: "Example phone",
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    });

    expect(card.title).toBe("Uploads from Example phone have stopped being applied");
    expect(card.description).toContain("(hc_stuck)");
    expect(card.description).toContain("Nothing was lost");
    expect(card.description).toContain(PAGE_URL);
  });

  it("clamps a very long device name", () => {
    const card = buildSilenceCard({
      kind: "hc_stuck",
      deviceName: "y".repeat(2000),
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    });

    expect(card.title.length).toBeLessThan(140);
    expect(card.description).not.toContain("y".repeat(100));
  });
});

describe("buildSilenceCard: every kind", () => {
  const NAME = "z".repeat(5000);
  const cards = [
    buildSilenceCard({
      kind: "cron_stale",
      schedule: "full_refresh",
      reasonCode: "c".repeat(5000),
      thresholdHours: 12,
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    }),
    buildSilenceCard({
      kind: "hc_upload_stale",
      deviceName: NAME,
      thresholdHours: 48,
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    }),
    buildSilenceCard({
      kind: "mail_rejected",
      reasonCode: "c".repeat(5000),
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    }),
    buildSilenceCard({
      kind: "hc_stuck",
      deviceName: NAME,
      occurredAt: OCCURRED_AT,
      pageUrl: PAGE_URL,
    }),
  ];

  it("keeps the description within 900 characters whatever the inputs", () => {
    for (const card of cards) {
      expect(card.description.length).toBeLessThanOrEqual(900);
      expect(card.title.length).toBeGreaterThan(0);
    }
  });

  it("carries the three numbered steps and only the path it was given", () => {
    for (const card of cards) {
      expect(card.description).toMatch(/1\. Open https:\/\/healthy\.example\.test\/phone /u);
      expect(card.description).toMatch(/2\. /u);
    }
  });

  it("never puts an id in a card", () => {
    const small = [
      buildSilenceCard({
        kind: "hc_upload_stale",
        deviceName: "Example phone",
        thresholdHours: 48,
        occurredAt: OCCURRED_AT,
        pageUrl: PAGE_URL,
      }),
      buildSilenceCard({
        kind: "hc_stuck",
        deviceName: "Example phone",
        occurredAt: OCCURRED_AT,
        pageUrl: PAGE_URL,
      }),
    ];
    for (const card of small) {
      expect(`${card.title}\n${card.description}`).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-|upload:|hc_runner:|device:/u,
      );
    }
  });
});
