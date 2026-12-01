// Which Practitioners the full refresh asks to resolve. Pure: no D1, no network.
// It sits in the integration suite only because `src/sync/references.ts` imports
// D1-typed modules, which the Node unit config does not type. Every id is synthetic.

import { describe, expect, it } from "vitest";

import { collectPractitionerReferences } from "../../../src/sync/references.ts";

import type * as fhir4 from "fhir/r4";

describe("collectPractitionerReferences", () => {
  const order: fhir4.ServiceRequest = {
    resourceType: "ServiceRequest",
    id: "sr-1",
    status: "active",
    intent: "order",
    subject: { reference: "Patient/pat-1" },
    requester: { reference: "Practitioner/p-req" },
    performer: [
      { reference: "Practitioner/p-perf" },
      { reference: "Organization/org-1" },
      { reference: "Practitioner/p-req" },
    ],
  };
  const report: fhir4.DiagnosticReport = {
    resourceType: "DiagnosticReport",
    id: "dr-1",
    status: "final",
    code: { text: "Synthetic panel" },
    performer: [{ reference: "Practitioner/p-lab" }],
    resultsInterpreter: [
      { reference: "https://fhir.example.test/api/FHIR/R4/Practitioner/p-read" },
    ],
  };
  const document: fhir4.DocumentReference = {
    resourceType: "DocumentReference",
    id: "doc-1",
    status: "current",
    content: [{ attachment: { url: "Binary/b1" } }],
    author: [{ reference: "Practitioner/p-author/_history/3" }, { display: "No reference" }],
  };

  it("collects requester, performer, interpreter and author, once each, in first-seen order", () => {
    const keys = collectPractitionerReferences([order, report, document]).map((ref) => ref.key);

    expect(keys).toStrictEqual([
      "Practitioner/p-req",
      "Practitioner/p-perf",
      "Practitioner/p-lab",
      "Practitioner/p-read",
      "Practitioner/p-author",
    ]);
  });

  it("ignores other resource types and references that are not Practitioners", () => {
    const encounter: fhir4.Encounter = {
      resourceType: "Encounter",
      id: "enc-1",
      status: "finished",
      class: { code: "AMB" },
      participant: [{ individual: { reference: "Practitioner/p-enc" } }],
    };

    expect(collectPractitionerReferences([encounter])).toStrictEqual([]);
    const role: fhir4.ServiceRequest = {
      ...order,
      requester: { reference: "PractitionerRole/r-1" },
      performer: [],
    };
    expect(collectPractitionerReferences([role])).toStrictEqual([]);
  });
});
