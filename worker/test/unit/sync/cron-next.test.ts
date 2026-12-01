// When a cron expression next fires, in UTC. Pure.

import { describe, expect, it } from "vitest";

import { nextCronRun } from "../../../src/sync/cron-next.ts";

const at = (iso: string): number => Date.parse(iso) / 1000;

describe("nextCronRun", () => {
  it("finds the next minute of an hourly schedule, strictly after now", () => {
    expect(nextCronRun("7 * * * *", at("2026-06-01T00:00:00Z"))).toBe(at("2026-06-01T00:07:00Z"));
    expect(nextCronRun("7 * * * *", at("2026-06-01T00:06:59Z"))).toBe(at("2026-06-01T00:07:00Z"));
    // Exactly on the minute is not "next": it has already fired.
    expect(nextCronRun("7 * * * *", at("2026-06-01T00:07:00Z"))).toBe(at("2026-06-01T01:07:00Z"));
    expect(nextCronRun("7 * * * *", at("2026-06-01T23:30:00Z"))).toBe(at("2026-06-02T00:07:00Z"));
  });

  it("reads a list of hours", () => {
    const cron = "23 2,6,10,14,18,22 * * *";

    expect(nextCronRun(cron, at("2026-06-01T00:00:00Z"))).toBe(at("2026-06-01T02:23:00Z"));
    expect(nextCronRun(cron, at("2026-06-01T02:23:00Z"))).toBe(at("2026-06-01T06:23:00Z"));
    expect(nextCronRun(cron, at("2026-06-01T22:23:00Z"))).toBe(at("2026-06-02T02:23:00Z"));
    expect(nextCronRun(cron, at("2026-06-01T12:00:00Z"))).toBe(at("2026-06-01T14:23:00Z"));
  });

  it("reads a minute step", () => {
    expect(nextCronRun("*/10 * * * *", at("2026-06-01T00:42:10Z"))).toBe(
      at("2026-06-01T00:50:00Z"),
    );
    expect(nextCronRun("*/10 * * * *", at("2026-06-01T00:55:00Z"))).toBe(
      at("2026-06-01T01:00:00Z"),
    );
  });

  it("refuses an expression shape it was not written for, rather than guess", () => {
    expect(() => nextCronRun("7 * * * 1", 0)).toThrow("unsupported cron expression");
    expect(() => nextCronRun("7 * *", 0)).toThrow("unsupported cron expression");
    expect(() => nextCronRun("61 * * * *", 0)).toThrow("unsupported cron field");
    expect(() => nextCronRun("0 1-3 * * *", 0)).toThrow("unsupported cron field");
  });
});
