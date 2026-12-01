import { describe, expect, it } from "vitest";

import { normalizeDiagnosticReport } from "../../../../src/fhir/normalize/diagnostic-report.ts";

import { testCtx } from "./fixtures.ts";

import type * as fhir4 from "fhir/r4";

describe("normalizeDiagnosticReport", () => {
  it("maps code, category, conclusion, and reference lists", () => {
    const resource: fhir4.DiagnosticReport = {
      resourceType: "DiagnosticReport",
      id: "dr-1",
      status: "final",
      category: [{ text: "Laboratory" }],
      code: { text: "Basic Metabolic Panel" },
      effectiveDateTime: "2026-08-01T08:00:00Z",
      issued: "2026-08-01T09:00:00Z",
      conclusion: "Within normal limits.",
      result: [{ reference: "Observation/obs-1" }, { reference: "Observation/obs-2" }],
      presentedForm: [{ url: "Binary/report-1", contentType: "application/pdf" }],
    };

    const result = normalizeDiagnosticReport(resource, testCtx());

    expect(result).toMatchObject({
      resourceType: "DiagnosticReport",
      id: "dr-1",
      code: "Basic Metabolic Panel",
      category: ["Laboratory"],
      effective: "2026-08-01T08:00:00Z",
      issued: "2026-08-01T09:00:00Z",
      status: "final",
      conclusion: "Within normal limits.",
      resultRefs: ["Observation/obs-1", "Observation/obs-2"],
      presentedFormRefs: ["Binary/report-1"],
    });
  });

  it("keeps each presentedForm attachment's url, type and title, but never its body", () => {
    const resource: fhir4.DiagnosticReport = {
      resourceType: "DiagnosticReport",
      id: "dr-3",
      status: "final",
      code: { text: "Imaging report" },
      presentedForm: [
        { url: "Binary/report-1", contentType: "text/html", title: "Report" },
        { url: "Binary/report-2", contentType: "application/pdf", data: "SW52ZW50ZWQ=" },
        { title: "Only a title" },
        {},
      ],
    };

    const result = normalizeDiagnosticReport(resource, testCtx());

    expect(result.presentedForm).toStrictEqual([
      { url: "Binary/report-1", contentType: "text/html", title: "Report" },
      { url: "Binary/report-2", contentType: "application/pdf" },
      { title: "Only a title" },
    ]);
    // The urls alone stay as they were, for callers that read them.
    expect(result.presentedFormRefs).toStrictEqual(["Binary/report-1", "Binary/report-2"]);
    expect(JSON.stringify(result)).not.toContain("SW52ZW50ZWQ=");
  });

  it("has empty arrays and omits conclusion when there is nothing to report", () => {
    const resource: fhir4.DiagnosticReport = {
      resourceType: "DiagnosticReport",
      id: "dr-2",
      status: "registered",
      code: { text: "Pending panel" },
    };

    const result = normalizeDiagnosticReport(resource, testCtx());

    expect(result.resultRefs).toEqual([]);
    expect(result.presentedFormRefs).toEqual([]);
    expect(result.presentedForm).toEqual([]);
    expect(Object.hasOwn(result, "conclusion")).toBe(false);
  });
});
