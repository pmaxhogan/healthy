// What the change registry reads off a FHIR resource: a status code it may
// store in the clear, and the text its change digest is taken over -- plus the
// two pins that keep those honest: the digest revision, and the tracked-type
// list migration 0023 seeded from.
//
// Every resource is synthetic.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CHANGE_DIGEST_REVISION, TRACKED_FHIR_TYPES } from "../../../src/db/item-vocabulary.ts";
import {
  fhirDigestInput,
  fhirStatus,
  statusCode,
  statusFieldOf,
} from "../../../src/fhir/change-facts.ts";

describe("statusCode", () => {
  it("keeps a short code and refuses anything that could carry words", () => {
    expect(statusCode("active")).toBe("active");
    expect(statusCode("entered-in-error")).toBe("entered-in-error");
    expect(statusCode("Scheduled")).toBe("Scheduled");
    expect(statusCode("two words")).toBeNull();
    expect(statusCode("")).toBeNull();
    expect(statusCode("x".repeat(41))).toBeNull();
    expect(statusCode(3)).toBeNull();
  });
});

describe("fhirStatus", () => {
  it("reads clinicalStatus for conditions and allergies, lifecycleStatus for goals", () => {
    expect(
      fhirStatus({
        resourceType: "Condition",
        clinicalStatus: { coding: [{ code: "resolved" }], text: "Resolved by a person" },
      }),
    ).toBe("resolved");
    expect(
      fhirStatus({ resourceType: "AllergyIntolerance", clinicalStatus: { text: "free" } }),
    ).toBeNull();
    expect(fhirStatus({ resourceType: "Goal", lifecycleStatus: "active" })).toBe("active");
    expect(fhirStatus({ resourceType: "Observation", status: "final" })).toBe("final");
    expect(fhirStatus({ resourceType: "Patient" })).toBeNull();
  });

  it("names the field the status is served in", () => {
    expect(statusFieldOf("Condition")).toBe("clinicalStatus");
    expect(statusFieldOf("Goal")).toBe("lifecycleStatus");
    expect(statusFieldOf("Encounter")).toBe("status");
  });
});

describe("fhirDigestInput", () => {
  const base = {
    resourceType: "Observation",
    id: "obs-1",
    status: "final",
    code: { text: "Example analyte" },
    valueQuantity: { value: 5, unit: "mg/dL" },
    effectiveDateTime: "2026-04-01T10:00:00Z",
  };

  it("does not move when only meta.lastUpdated does", () => {
    expect(
      fhirDigestInput({ ...base, meta: { lastUpdated: "2026-04-02T00:00:00Z" } }),
    ).toStrictEqual(fhirDigestInput({ ...base, meta: { lastUpdated: "2026-05-09T00:00:00Z" } }));
  });

  it("moves when the value does", () => {
    expect(fhirDigestInput({ ...base, valueQuantity: { value: 6, unit: "mg/dL" } })).not.toBe(
      fhirDigestInput(base),
    );
  });

  it("is null for something that is not a resource", () => {
    expect(fhirDigestInput({ id: "x" })).toBeNull();
    expect(fhirDigestInput(null)).toBeNull();
  });
});

/**
One synthetic resource per normalizer whose output feeds a digest, and the
SHA-256 of its digest input under {@link PINNED_REVISION}. When a normalizer
changes what it emits, every stored digest moves: that must come with a bump
of `CHANGE_DIGEST_REVISION`, or every item of that type is reported `updated`.
*/
const FIXTURES: Record<string, unknown> = {
  Condition: {
    resourceType: "Condition",
    id: "cond-1",
    clinicalStatus: { coding: [{ code: "active" }] },
    category: [{ coding: [{ code: "problem-list-item" }] }],
    code: { text: "Example condition", coding: [{ system: "urn:example:snomed", code: "1" }] },
    onsetDateTime: "2025-01-01",
    meta: { lastUpdated: "2026-01-01T00:00:00Z" },
  },
  Observation: {
    resourceType: "Observation",
    id: "obs-1",
    status: "final",
    category: [{ coding: [{ code: "laboratory" }] }],
    code: { text: "Example analyte" },
    valueQuantity: { value: 5, unit: "mg/dL" },
    effectiveDateTime: "2026-04-01T10:00:00Z",
  },
  Encounter: {
    resourceType: "Encounter",
    id: "enc-1",
    status: "finished",
    class: { code: "AMB" },
    type: [{ text: "Office visit" }],
    period: { start: "2026-03-01T09:00:00Z", end: "2026-03-01T09:30:00Z" },
  },
  MedicationRequest: {
    resourceType: "MedicationRequest",
    id: "med-1",
    status: "active",
    intent: "order",
    medicationCodeableConcept: { text: "Example tablet" },
    authoredOn: "2026-02-01",
  },
  ServiceRequest: {
    resourceType: "ServiceRequest",
    id: "sr-1",
    status: "active",
    intent: "order",
    code: { text: "Example referral" },
  },
};

const PINNED_REVISION = 1;
const pinnedRevision: number = PINNED_REVISION;
const PINNED: Record<string, string> = {
  Condition: "562bfbe2710a2d504a712a5a8f990e425b4151cc25fb603532770116b03f439b",
  Observation: "2a863377e2eee1b12de58ee3530a5266f7610b307807fc154266780639e14ccd",
  Encounter: "fe848a5136d01cee66360de2997746c8cac95d42f0a980ce43f9d94078e77355",
  MedicationRequest: "b8c48c0975dff0e9dc4bb5bfdc1ace77433b39e31f02aada5390eb68da2a2b4b",
  ServiceRequest: "ab201767cd7c30a5f28dae2671e40211881711fe43e43505fc902e44316ef944",
};

describe("CHANGE_DIGEST_REVISION", () => {
  it("is raised whenever a normalizer's output for a pinned fixture changes", () => {
    const actual = Object.fromEntries(
      Object.entries(FIXTURES).map(([type, resource]) => [
        type,
        createHash("sha256")
          .update(fhirDigestInput(resource) ?? "")
          .digest("hex"),
      ]),
    );
    if ((CHANGE_DIGEST_REVISION as number) !== pinnedRevision) {
      throw new Error(
        `CHANGE_DIGEST_REVISION is ${String(CHANGE_DIGEST_REVISION)} but the pins are for ` +
          `${String(PINNED_REVISION)}: set PINNED_REVISION to it and PINNED to ${JSON.stringify(actual)}`,
      );
    }
    const pinned = new Map(Object.entries(PINNED));
    const moved = Object.entries(actual)
      .filter(([type, hash]) => pinned.get(type) !== hash)
      .map(([type]) => type);
    expect(
      moved,
      `the digest input of ${moved.join(", ")} changed. A normalizer now emits something ` +
        "different, so every stored digest of that type would read as `updated`. Bump " +
        "CHANGE_DIGEST_REVISION in worker/src/db/item-vocabulary.ts (the next pass then " +
        "re-takes every digest silently), then set PINNED_REVISION to it and PINNED to " +
        JSON.stringify(actual),
    ).toStrictEqual([]);
  });
});

describe("migration 0023", () => {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed path inside the repo, resolved against this file
  const sql = readFileSync(new URL("../../../migrations/0023_item_changes.sql", import.meta.url), {
    encoding: "utf8",
  });
  /** Every `resource_type IN (...)` list in the migration, as sets. */
  const lists = Array.from(
    sql.matchAll(/resource_type IN \(([^)]*)\)/gu),
    (match) => new Set(Array.from((match[1] ?? "").matchAll(/'([A-Za-z]+)'/gu), (name) => name[1])),
  );

  it("seeds exactly the tracked FHIR types", () => {
    const tracked = new Set<string>(TRACKED_FHIR_TYPES);
    const withoutEncounter = new Set([...tracked].filter((type) => type !== "Encounter"));

    expect(lists).toHaveLength(3);
    expect(lists[0]).toStrictEqual(tracked);
    expect(lists[1]).toStrictEqual(tracked);
    // Cached rows prove a full pass for every type but Encounter, which the
    // hourly calendar sync also writes from a partial window.
    expect(lists[2]).toStrictEqual(withoutEncounter);
  });
});
