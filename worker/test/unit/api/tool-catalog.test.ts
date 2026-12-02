// The MCP tool catalogue.
//
// It is a hand-written description of another module's surface (see the note at the
// top of worker/src/api/tool-catalog.ts), so what is worth pinning is its internal
// consistency and the locked names -- the two things a careless edit breaks.

import { describe, expect, it } from "vitest";

import { TOOL_CATALOG } from "../../../src/api/tool-catalog.ts";

/** The locked list from the build spec. A rename here is a UI/MCP mismatch. */
const EXPECTED_NAMES = [
  "list_health_systems",
  "get_sync_status",
  "sync_health_systems",
  "get_patient_profile",
  "get_appointments",
  "get_encounters",
  "get_conditions",
  "get_medications",
  "get_medication_fills",
  "get_allergies",
  "get_immunizations",
  "get_lab_results",
  "get_vitals",
  "get_social_history",
  "get_procedures",
  "get_diagnostic_reports",
  "get_documents",
  "get_document_text",
  "get_messages",
  "get_message_thread",
  "get_message_attachment",
  "refresh_messages",
  "get_care_team",
  "get_care_plans",
  "get_goals",
  "get_devices",
  "get_coverage",
  "get_service_requests",
  "get_referrals",
  "get_portal_orders",
  "get_portal_documents",
  "get_portal_document_content",
  "get_health_summary",
  "get_changes",
  "hc_coverage",
  "hc_sync_status",
  "hc_records",
  "hc_aggregate",
  "hr_series",
  "hr_events",
  "sleep_sessions",
  "exercise_sessions",
  "blood_pressure",
  "daily_summary",
  "data_quality",
  "google_health_daily",
];

describe("TOOL_CATALOG", () => {
  it("lists exactly the tools the build spec locked", () => {
    expect(TOOL_CATALOG.map((tool) => tool.name)).toStrictEqual(EXPECTED_NAMES);
  });

  it("has no duplicate names", () => {
    expect(new Set(TOOL_CATALOG.map((tool) => tool.name)).size).toBe(TOOL_CATALOG.length);
  });

  it("names every tool in snake_case, as the MCP protocol expects", () => {
    for (const tool of TOOL_CATALOG) expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("describes every tool, so the deny-list UI is legible", () => {
    for (const tool of TOOL_CATALOG) {
      expect(tool.description.length, tool.name).toBeGreaterThan(10);
      expect(tool.description.endsWith("."), tool.name).toBe(true);
    }
  });

  it("names FHIR resource types, which is what a resource deny-rule matches", () => {
    for (const tool of TOOL_CATALOG) {
      for (const type of tool.resourceTypes) {
        // Upper camel: a lower-case entry would never match a rule the owner wrote
        // against a FHIR resource type. A phone's Health Connect types are the
        // same names behind `hc:`, which is how its rows are tagged, and Google
        // Health's metrics are tagged `gh:` the same way.
        expect(type, tool.name).toMatch(/^(?:[A-Z][A-Za-z]+|(?:hc|gh):[A-Z][A-Za-z0-9]+)$/);
      }
    }
  });

  it("gives every Health Connect tool hc: types and no FHIR ones", () => {
    const aboutHealthSystems = new Set([
      "list_health_systems",
      "sync_health_systems",
      "refresh_messages",
    ]);
    const phoneTools = TOOL_CATALOG.filter((tool) => !tool.name.startsWith("get_"))
      .filter((tool) => !aboutHealthSystems.has(tool.name))
      .filter((tool) => !tool.name.startsWith("google_health_"));

    expect(phoneTools).toHaveLength(11);
    for (const tool of phoneTools) {
      expect(
        tool.resourceTypes.every((type) => type.startsWith("hc:")),
        tool.name,
      ).toBe(true);
    }
  });

  it("gives the Google Health tool gh: types, one per metric", () => {
    const tool = TOOL_CATALOG.find((entry) => entry.name === "google_health_daily");

    expect(tool?.resourceTypes).toContain("gh:DailyOxygenSaturation");
    expect(tool?.resourceTypes.every((type) => type.startsWith("gh:"))).toBe(true);
  });

  it("gives the five cross-cutting tools no resource types", () => {
    // Two return no record at all: they ask for a sync, or a message refresh,
    // and report on the asking.
    const crossCutting = new Set([
      "list_health_systems",
      "get_sync_status",
      "sync_health_systems",
      "refresh_messages",
      "get_health_summary",
    ]);
    const summaries = TOOL_CATALOG.filter((tool) => crossCutting.has(tool.name));
    const perResource = TOOL_CATALOG.filter((tool) => !crossCutting.has(tool.name));

    expect(summaries.map((tool) => tool.resourceTypes)).toStrictEqual([[], [], [], [], []]);
    for (const tool of perResource) {
      expect(tool.resourceTypes.length, tool.name).toBeGreaterThan(0);
    }
  });
});
