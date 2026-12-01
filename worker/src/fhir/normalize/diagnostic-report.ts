import { codeText, dedupeStrings, pickDate } from "./helpers.ts";

import type {
  FieldAlias,
  NormalizeCtx,
  NormalizedDiagnosticReport,
  NormalizedDocumentAttachment,
} from "./types.ts";
import type * as fhir4 from "fhir/r4";

/** For the MCP policy's `field` rule engine, see `observation.ts`'s comment. */
export const FIELD_ALIASES: readonly FieldAlias[] = [
  {
    normalized: ["effective"],
    raw: [["effectiveDateTime"], ["effectivePeriod", "start"]],
    rendered: true,
  },
  { normalized: ["resultRefs"], raw: [["result", "[]", "reference"]], rendered: true },
  { normalized: ["presentedFormRefs"], raw: [["presentedForm", "[]", "url"]], rendered: true },
];

/** One `presentedForm` attachment's metadata; the body is never carried, only where to fetch it. */
function toPresentedForm(attachment: fhir4.Attachment): NormalizedDocumentAttachment | undefined {
  if (!attachment.contentType && !attachment.url && !attachment.title) return undefined;
  return {
    ...(attachment.contentType && { contentType: attachment.contentType }),
    ...(attachment.url && { url: attachment.url }),
    ...(attachment.title && { title: attachment.title }),
  };
}

export function normalizeDiagnosticReport(
  resource: fhir4.DiagnosticReport,
  ctx: NormalizeCtx,
): NormalizedDiagnosticReport {
  const code = codeText(resource.code);
  const category = dedupeStrings((resource.category ?? []).map((cc) => codeText(cc)));
  const effective = pickDate(resource.effectiveDateTime, resource.effectivePeriod?.start);
  const resultRefs = dedupeStrings((resource.result ?? []).map((ref) => ref.reference));
  const presentedFormRefs = dedupeStrings(
    (resource.presentedForm ?? []).map((attachment) => attachment.url),
  );
  const presentedForm = (resource.presentedForm ?? [])
    .map((attachment) => toPresentedForm(attachment))
    .filter((attachment): attachment is NormalizedDocumentAttachment => attachment !== undefined);

  return {
    resourceType: "DiagnosticReport",
    id: resource.id ?? "",
    healthSystem: ctx.healthSystem,
    ...(resource.meta?.lastUpdated && { lastUpdated: resource.meta.lastUpdated }),
    ...(code && { code }),
    category,
    ...(effective && { effective }),
    ...(resource.issued && { issued: resource.issued }),
    status: resource.status,
    ...(resource.conclusion && { conclusion: resource.conclusion }),
    resultRefs,
    presentedFormRefs,
    presentedForm,
  };
}
