import { describe, expect, it } from "vitest";

import { isUsOnlyUrl } from "../../../src/lib/us-only-hosts.ts";

describe("isUsOnlyUrl", () => {
  it.each([
    "https://practice.modmedapp.com/ema/ws/v3/auth/data/patient",
    "https://sso.ema.md/auth/realms/x/protocol/openid-connect/token",
    "https://practice.mmi.prod.fhir.ema-api.com/fhir/r4/metadata",
    "https://PRACTICE.ModMedApp.com/",
  ])("matches %s", (url) => {
    expect(isUsOnlyUrl(url)).toBe(true);
  });

  it.each([
    "https://fhir.example.test/r4/Patient",
    "https://notmodmedapp.com/",
    "https://modmedapp.com.example.test/",
    "https://example.test/?next=https://sso.ema.md/",
    "https://sso.ema.md@example.test/",
    // Built rather than written: `eslint --fix` turns the literal into https.
    "https://practice.modmedapp.com/".replace("https:", "http:"),
    "not a url",
  ])("does not match %s", (url) => {
    expect(isUsOnlyUrl(url)).toBe(false);
  });
});
