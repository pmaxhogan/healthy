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

  it("does not move when only issued does and the Observation has no effective time", () => {
    const generated = {
      resourceType: "Observation",
      id: "obs-2",
      status: "final",
      category: [{ coding: [{ code: "social-history" }] }],
      code: { text: "Example screening answer" },
      valueCodeableConcept: { text: "Example answer" },
    };
    const first = fhirDigestInput({ ...generated, issued: "2026-04-01T02:23:47Z" });
    const second = fhirDigestInput({ ...generated, issued: "2026-04-01T06:23:47Z" });

    expect(first).not.toBeNull();
    expect(second).toStrictEqual(first);
    // The answer itself is still watched.
    expect(
      fhirDigestInput({
        ...generated,
        issued: "2026-04-01T06:23:47Z",
        valueCodeableConcept: { text: "Another answer" },
      }),
    ).not.toBe(first);
  });

  it("moves when issued does and the Observation has an effective time", () => {
    expect(fhirDigestInput({ ...base, issued: "2026-04-02T00:00:00Z" })).not.toBe(
      fhirDigestInput({ ...base, issued: "2026-04-03T00:00:00Z" }),
    );
  });

  it("is null for something that is not a resource", () => {
    expect(fhirDigestInput({ id: "x" })).toBeNull();
    expect(fhirDigestInput(null)).toBeNull();
  });
});

/** A pre-signed object-store link: the same object, a query minted afresh per read. */
function signed(path: string, query: string): string {
  return `https://files.example.com/bucket/${path}?${query}`;
}
const FIRST_SIGNATURE =
  "X-Example-Algorithm=HMAC-SHA256&X-Example-Date=20261202T021000Z&X-Example-Expires=300&X-Example-Signature=aaaa";
const SECOND_SIGNATURE =
  "X-Example-Algorithm=HMAC-SHA256&X-Example-Date=20261202T061000Z&X-Example-Expires=300&X-Example-Signature=bbbb#page=2";

function signedDocument(url: string): Record<string, unknown> {
  return {
    resourceType: "DocumentReference",
    id: "doc-signed",
    status: "current",
    type: { text: "Example note" },
    date: "2026-01-05T00:00:00Z",
    content: [{ attachment: { contentType: "application/pdf", url, title: "Example" } }],
  };
}

function signedReport(url: string): Record<string, unknown> {
  return {
    resourceType: "DiagnosticReport",
    id: "dr-signed",
    status: "final",
    code: { text: "Example panel" },
    presentedForm: [{ url, contentType: "application/pdf" }],
  };
}

/** A DocumentReference no normalizer can read: `content` holds a null. */
function unreadableDocument(url: string): Record<string, unknown> {
  return {
    resourceType: "DocumentReference",
    id: "doc-broken",
    status: "current",
    content: [{ attachment: { url } }, null],
    presentedForm: [{ url }],
  };
}

function digestOf(make: (url: string) => unknown, url: string): string | null {
  return fhirDigestInput(make(url));
}

describe("fhirDigestInput on an attachment url re-signed on every read", () => {
  const docOne = signed("doc-1.pdf", FIRST_SIGNATURE);
  const docOneAgain = signed("doc-1.pdf", SECOND_SIGNATURE);
  const docTwo = signed("doc-2.pdf", FIRST_SIGNATURE);

  it("does not move a DocumentReference's digest input when only the query moves", () => {
    const first = digestOf(signedDocument, docOne);
    expect(first).toBe(digestOf(signedDocument, docOneAgain));
    expect(first).toContain('"url":"https://files.example.com/bucket/doc-1.pdf"');
    expect(first).not.toContain("X-Example");
  });

  it("moves it when the path does", () => {
    expect(digestOf(signedDocument, docOne)).not.toBe(digestOf(signedDocument, docTwo));
  });

  it("leaves a relative Binary reference and a string that is no url whole", () => {
    expect(digestOf(signedDocument, "Binary/x?y=1")).toContain('"url":"Binary/x?y=1"');
    expect(digestOf(signedDocument, "Binary/x")).not.toBe(digestOf(signedDocument, "Binary/y"));
    expect(digestOf(signedDocument, "not a url?at=all")).toContain('"url":"not a url?at=all"');
  });

  it("does the same for a DiagnosticReport's presentedForm and its refs", () => {
    const first = digestOf(signedReport, docOne);
    expect(first).toBe(digestOf(signedReport, docOneAgain));
    expect(first).not.toContain("X-Example");
    expect(first).not.toBe(digestOf(signedReport, docTwo));
    expect(digestOf(signedReport, "Binary/bin-9")).toContain(
      '"presentedFormRefs":["Binary/bin-9"]',
    );
  });

  it("does the same in the fallback for a resource no normalizer can read", () => {
    const first = digestOf(unreadableDocument, docOne);
    expect(first).toContain("unnormalized");
    expect(first).not.toContain("X-Example");
    expect(first).toBe(digestOf(unreadableDocument, docOneAgain));
    expect(first).not.toBe(digestOf(unreadableDocument, docTwo));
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
  Patient: {
    resourceType: "Patient",
    id: "pat-1",
    name: [{ family: "Testperson", given: ["Test"] }],
    gender: "other",
    birthDate: "1990-01-01",
  },
  MedicationDispense: {
    resourceType: "MedicationDispense",
    id: "disp-1",
    status: "completed",
    medicationCodeableConcept: { text: "Example tablet" },
    whenHandedOver: "2026-02-03",
    quantity: { value: 30, unit: "tablet" },
  },
  AllergyIntolerance: {
    resourceType: "AllergyIntolerance",
    id: "alg-1",
    clinicalStatus: { coding: [{ code: "active" }] },
    code: { text: "Example substance" },
    criticality: "low",
    reaction: [{ manifestation: [{ text: "Example reaction" }] }],
  },
  Immunization: {
    resourceType: "Immunization",
    id: "imm-1",
    status: "completed",
    vaccineCode: { text: "Example vaccine" },
    occurrenceDateTime: "2026-01-02",
  },
  Procedure: {
    resourceType: "Procedure",
    id: "proc-1",
    status: "completed",
    code: { text: "Example procedure" },
    performedDateTime: "2026-01-03",
  },
  DiagnosticReport: {
    resourceType: "DiagnosticReport",
    id: "dr-1",
    status: "final",
    code: { text: "Example panel" },
    category: [{ coding: [{ code: "LAB" }] }],
    effectiveDateTime: "2026-01-04",
    presentedForm: [{ url: "Binary/bin-1", contentType: "text/html", title: "Example report" }],
  },
  DocumentReference: {
    resourceType: "DocumentReference",
    id: "doc-1",
    status: "current",
    type: { text: "Example note" },
    date: "2026-01-05T00:00:00Z",
    content: [{ attachment: { contentType: "text/html", url: "Binary/bin-2" } }],
  },
  CarePlan: {
    resourceType: "CarePlan",
    id: "cp-1",
    status: "active",
    intent: "plan",
    title: "Example plan",
    category: [{ text: "Example category" }],
  },
  CareTeam: {
    resourceType: "CareTeam",
    id: "ct-1",
    status: "active",
    name: "Example team",
    participant: [{ role: [{ text: "Example role" }], member: { display: "Example Member" } }],
  },
  Goal: {
    resourceType: "Goal",
    id: "goal-1",
    lifecycleStatus: "active",
    description: { text: "Example goal" },
    startDate: "2026-01-06",
  },
  Device: {
    resourceType: "Device",
    id: "dev-1",
    status: "active",
    type: { text: "Example device" },
  },
  Coverage: {
    resourceType: "Coverage",
    id: "cov-1",
    status: "active",
    beneficiary: { reference: "Patient/pat-1" },
    payor: [{ display: "Example Payer" }],
    subscriberId: "SYNTHETIC-1",
  },
  Specimen: {
    resourceType: "Specimen",
    id: "spec-1",
    status: "available",
    type: { text: "Example specimen" },
  },
};

const PINNED_REVISION = 3;
const pinnedRevision: number = PINNED_REVISION;
const PINNED: Record<string, string> = {
  Condition: "562bfbe2710a2d504a712a5a8f990e425b4151cc25fb603532770116b03f439b",
  Observation: "2a863377e2eee1b12de58ee3530a5266f7610b307807fc154266780639e14ccd",
  Encounter: "fe848a5136d01cee66360de2997746c8cac95d42f0a980ce43f9d94078e77355",
  MedicationRequest: "b8c48c0975dff0e9dc4bb5bfdc1ace77433b39e31f02aada5390eb68da2a2b4b",
  ServiceRequest: "11499af69913e04573ed0a5ede36f2a597b2d1f079766e64f2643e69a6761ebe",
  Patient: "b9b6eaa7e1ed22087ab675d2aabafbd3b613cb1459c4c3deb7c924320ecb5c15",
  MedicationDispense: "01f24cbd170fd6fb61676fc1dc4d1554fec2f3ff41889883e71e3403f22ce7b2",
  AllergyIntolerance: "533c1ab284159063cd473bb84b674fed72009146fe8f3ece6e4545c7250ab1e3",
  Immunization: "46526354cefcee95a9c2cd001492949d24dde9709fa8e5bdd7b293c98e0a7302",
  Procedure: "224eaf1acaa9da32b9cff534149d1cd1910550778a98138fcfe9037d31190c5b",
  DiagnosticReport: "0658835500c9d053f645d746e6d3329f5b02ce6c1be76dc631b88b8ac6b96a22",
  DocumentReference: "c8397038a19cffcd9c4eed91cdbed7a1de38eb7ef0402252db5daecd7bd23d85",
  CarePlan: "531be69d6095dd280937dd43498784f592d487b7669c59d591d0a719712098a6",
  CareTeam: "38873c726abf181928cc90a537a95db89dd9b9feeeb23cad6200f0deef251191",
  Goal: "d21c528f755fa218a55f4276c3acceaa6010deaaca879ae2ffdd6f3e41a58691",
  Device: "1e6c2496a32d81f8f81ddf67f982b12a596b7383ebc3b9849e4088fca1b82763",
  Coverage: "883bc1213b80e797b188e0050aa204261d22635406a67ea89c32a2b8a6cf50d5",
  Specimen: "e98357d6eb718ee0f1492c5d284f13b09ed31cd51fa35666258c88b81360dcf5",
};

describe("CHANGE_DIGEST_REVISION", () => {
  it("pins a fixture for every tracked FHIR type, each read by its real normalizer", () => {
    expect(new Set(Object.keys(FIXTURES))).toStrictEqual(new Set<string>(TRACKED_FHIR_TYPES));
    for (const resource of Object.values(FIXTURES)) {
      expect(fhirDigestInput(resource)).not.toContain("unnormalized");
    }
  });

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
