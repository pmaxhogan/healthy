import { codeText, codeTextSources, dedupeStrings, pickDate } from "./helpers.ts";

import type { FieldAlias, NormalizeCtx, NormalizedServiceRequest } from "./types.ts";
import type * as fhir4 from "fhir/r4";

/** For the MCP policy's `field` rule engine, see `observation.ts`'s comment. */
export const FIELD_ALIASES: readonly FieldAlias[] = [
  {
    normalized: ["occurrence"],
    raw: [["occurrenceDateTime"], ["occurrencePeriod", "start"]],
    rendered: true,
  },
  { normalized: ["reasons"], raw: [["reasonCode"]] },
  { normalized: ["reasons"], raw: codeTextSources("reasonCode"), rendered: true },
  { normalized: ["category"], raw: codeTextSources("category"), rendered: true },
  { normalized: ["notes"], raw: [["note"]] },
  { normalized: ["notes"], raw: [["note", "[]", "text"]], rendered: true },
];

export function normalizeServiceRequest(
  resource: fhir4.ServiceRequest,
  ctx: NormalizeCtx,
): NormalizedServiceRequest {
  const code = codeText(resource.code);
  const occurrence = pickDate(resource.occurrenceDateTime, resource.occurrencePeriod?.start);
  const requester = ctx.refs.display(resource.requester);
  const reasons = dedupeStrings((resource.reasonCode ?? []).map((reason) => codeText(reason)));
  const category = dedupeStrings((resource.category ?? []).map((cc) => codeText(cc)));
  const performer = dedupeStrings((resource.performer ?? []).map((ref) => ctx.refs.display(ref)));
  const notes = dedupeStrings((resource.note ?? []).map((note) => note.text));

  return {
    resourceType: "ServiceRequest",
    id: resource.id ?? "",
    healthSystem: ctx.healthSystem,
    ...(resource.meta?.lastUpdated && { lastUpdated: resource.meta.lastUpdated }),
    ...(code && { code }),
    status: resource.status,
    intent: resource.intent,
    ...(occurrence && { occurrence }),
    ...(resource.authoredOn && { authoredOn: resource.authoredOn }),
    category,
    ...(resource.priority && { priority: resource.priority }),
    ...(requester && { requester }),
    performer,
    reasons,
    notes,
    ...(resource.patientInstruction && { patientInstruction: resource.patientInstruction }),
  };
}
