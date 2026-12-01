import { describe, expect, it } from "vitest";

import { normalizeServiceRequest } from "../../../../src/fhir/normalize/service-request.ts";

import { testCtx } from "./fixtures.ts";

import type * as fhir4 from "fhir/r4";

describe("normalizeServiceRequest", () => {
  it("maps code, status, intent, occurrence, requester, and reasons", () => {
    const resource: fhir4.ServiceRequest = {
      resourceType: "ServiceRequest",
      id: "sr-1",
      status: "active",
      intent: "order",
      subject: { reference: "Patient/pat-1" },
      code: { text: "MRI Brain" },
      occurrenceDateTime: "2026-11-01",
      requester: { reference: "Practitioner/prac-1" },
      reasonCode: [{ text: "Headache" }],
    };

    const result = normalizeServiceRequest(resource, testCtx());

    expect(result).toMatchObject({
      resourceType: "ServiceRequest",
      id: "sr-1",
      code: "MRI Brain",
      status: "active",
      intent: "order",
      occurrence: "2026-11-01",
      requester: "Dr. Ada Example",
      reasons: ["Headache"],
    });
  });

  it("has an empty reasons array when there are none", () => {
    const resource: fhir4.ServiceRequest = {
      resourceType: "ServiceRequest",
      id: "sr-2",
      status: "draft",
      intent: "plan",
      subject: { reference: "Patient/pat-1" },
    };

    expect(normalizeServiceRequest(resource, testCtx()).reasons).toEqual([]);
  });

  it("maps when the order was placed, its category, priority, performer, notes and instruction", () => {
    const resource: fhir4.ServiceRequest = {
      resourceType: "ServiceRequest",
      id: "sr-3",
      status: "active",
      intent: "order",
      subject: { reference: "Patient/pat-1" },
      code: { text: "Referral to Example Specialty" },
      authoredOn: "2026-11-20T14:05:00Z",
      category: [{ text: "Referral" }, { coding: [{ code: "108252007", display: "Laboratory" }] }],
      priority: "routine",
      requester: { reference: "Practitioner/prac-1" },
      performer: [
        { reference: "Practitioner/prac-1" },
        { reference: "Practitioner/unknown", display: "Dr. Beta Example" },
        { reference: "Practitioner/unnamed" },
      ],
      note: [
        { text: "Call to schedule." },
        { text: "Call to schedule." },
        { text: "Bring records." },
      ],
      patientInstruction: "Fast for 8 hours.",
    };

    expect(normalizeServiceRequest(resource, testCtx())).toMatchObject({
      authoredOn: "2026-11-20T14:05:00Z",
      category: ["Referral", "Laboratory"],
      priority: "routine",
      requester: "Dr. Ada Example",
      performer: ["Dr. Ada Example", "Dr. Beta Example"],
      notes: ["Call to schedule.", "Bring records."],
      patientInstruction: "Fast for 8 hours.",
    });
  });

  it("omits the optional fields and gives empty lists when the order carries none", () => {
    const resource: fhir4.ServiceRequest = {
      resourceType: "ServiceRequest",
      id: "sr-4",
      status: "draft",
      intent: "plan",
      subject: { reference: "Patient/pat-1" },
    };

    const result = normalizeServiceRequest(resource, testCtx());

    expect(result).not.toHaveProperty("authoredOn");
    expect(result).not.toHaveProperty("priority");
    expect(result).not.toHaveProperty("patientInstruction");
    expect(result).toMatchObject({ category: [], performer: [], notes: [], reasons: [] });
  });
});
