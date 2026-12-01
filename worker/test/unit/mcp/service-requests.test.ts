// get_service_requests: the order's own date, the window it is filtered on, and
// the clinician names it carries, end to end over the in-memory transport.
//
// Every name and id is synthetic.

import { beforeEach, describe, expect, it } from "vitest";

import { buildRules } from "../../../src/policy/rules.ts";

import { HEALTH_SYSTEM_A, callTool, connectTools, fakeDeps, fakeState } from "./helpers.ts";

import type { PolicyRuleInput } from "../../../src/policy/rules.ts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

const REQUESTER_NAME = "Dr. Ada Synthetic-Requester";

function order(id: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    resourceType: "ServiceRequest",
    id,
    status: "active",
    intent: "order",
    subject: { reference: "Patient/pat-a" },
    code: { text: `Order ${id}` },
    ...extra,
  };
}

const POOL = {
  ServiceRequest: [
    // No occurrence at all: the shape of an order that was only placed.
    order("sr-placed", {
      authoredOn: "2026-03-10T15:00:00Z",
      category: [{ text: "Referral" }],
      priority: "routine",
      requester: { reference: "Practitioner/prac-req" },
      performer: [{ reference: "Practitioner/prac-req" }],
      note: [{ text: "Call to schedule." }],
      patientInstruction: "Bring your records.",
    }),
    order("sr-scheduled", {
      authoredOn: "2026-01-05T09:00:00Z",
      occurrenceDateTime: "2026-04-20",
    }),
    // Neither date: still left out of a windowed call, as before.
    order("sr-undated", {}),
  ],
  Practitioner: [
    {
      resourceType: "Practitioner",
      id: "prac-req",
      name: [{ family: "Synthetic-Requester", given: ["Ada"], prefix: ["Dr."] }],
    },
  ],
};

const deny = (target: string): PolicyRuleInput => ({ rule_type: "resource", target });

const world = { client: undefined as unknown as Client };

beforeEach(async () => {
  const state = fakeState({ pools: new Map([[HEALTH_SYSTEM_A, POOL]]) });
  world.client = await connectTools(fakeDeps(state));
});

describe("get_service_requests", () => {
  it("returns when an order was placed, its category, priority, performer, notes and instruction", async () => {
    const answer = await callTool(world.client, "get_service_requests");

    const placed = answer.items.find((item) => item.id === "sr-placed");
    expect(placed).toMatchObject({
      authoredOn: "2026-03-10T15:00:00Z",
      category: ["Referral"],
      priority: "routine",
      requester: REQUESTER_NAME,
      performer: [REQUESTER_NAME],
      notes: ["Call to schedule."],
      patientInstruction: "Bring your records.",
    });
  });

  it("windows an order with no occurrence on when it was placed", async () => {
    const answer = await callTool(world.client, "get_service_requests", {
      from: "2026-03-01",
      to: "2026-03-31",
    });

    expect(answer.items.map((item) => item.id)).toStrictEqual(["sr-placed"]);
  });

  it("windows an order that has an occurrence on the occurrence, not the placing date", async () => {
    const answer = await callTool(world.client, "get_service_requests", {
      from: "2026-04-01",
      to: "2026-04-30",
    });

    expect(answer.items.map((item) => item.id)).toStrictEqual(["sr-scheduled"]);
  });

  it("keeps an order with neither date when there is no window", async () => {
    const answer = await callTool(world.client, "get_service_requests");

    expect(answer.items.map((item) => item.id)).toContain("sr-undated");
  });

  it("still withholds a clinician's name, and says so, when the owner hides practitioners", async () => {
    const state = fakeState({
      pools: new Map([[HEALTH_SYSTEM_A, POOL]]),
      rules: buildRules([deny("Practitioner")]),
    });
    const client = await connectTools(fakeDeps(state));

    const answer = await callTool(client, "get_service_requests");

    expect(answer.text).not.toContain("Synthetic-Requester");
    expect(answer.warnings).toContain("policy_reference_display_removed:Practitioner");
  });
});
