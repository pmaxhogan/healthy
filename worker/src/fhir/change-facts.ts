/**
What the change registry (`worker/src/db/repos/item-changes.ts`) needs to know
about one FHIR resource: its status, as a short code, and the text its change
digest is taken over.

Pure: no bindings, no I/O. The digest itself is keyed and taken by the repo;
this module only decides what goes into it.

### Status

The status a `status_changed` event reports, read from the resource as a FHIR
code: `clinicalStatus` for a Condition or an AllergyIntolerance (a
CodeableConcept), `lifecycleStatus` for a Goal, `status` for everything else.
It is stored in the clear, so only a short code-shaped value is accepted
({@link statusCode}); anything else is treated as "no status", never stored.

### Digest input

The NORMALIZED item, the one a tool serves, minus what moves without the
record changing:

  - `lastUpdated`: an organisation can rewrite `meta.lastUpdated` on an
    unchanged resource, and that must not read as "updated".
  - reference names: the item is normalized with an empty reference resolver,
    so a name is taken only from the resource itself. Otherwise a Practitioner
    being cached (or expiring from the cache) would change the digest of every
    item that points at it.
  - the health system's display name, which the owner can rename.
  - `issued` on an Observation that has no effective time. Some organisations
    answer a social-history search with an Observation they generate on
    request: no `effective`, and an `issued` that is the instant of the search,
    so the same answer came back "updated" on every pass. Where an Observation
    has an effective time, `issued` stays in the digest (a re-issued result is a
    change); where it has none, its value, status and code still are.
  - the query string and fragment of an absolute http(s) attachment url
    (DocumentReference `attachments[].url`, DiagnosticReport
    `presentedForm[].url` and `presentedFormRefs`). Some vendors serve every
    attachment as a pre-signed object-store link whose signature, date and
    expiry are minted afresh on every search, so the same document came back
    with a new url on every pass. Origin and path are kept, so a link to a
    different object still moves the digest; a relative reference
    (`Binary/<id>`) is kept whole. Only the digest copy is changed: a tool
    still serves the url as it came.

What the normalizer leaves out of an item is, by construction, not a change a
tool could show. When a normalizer changes what it emits, every digest moves:
`CHANGE_DIGEST_REVISION` (in the repo) is raised with it, and the next pass
re-takes every digest silently. A unit test pins the output for synthetic
fixtures and says so when it moves.
*/

import { mapResolver, normalizeResource } from "./normalize/index.ts";

import type { NormalizeCtx } from "./normalize/index.ts";
import type * as fhir4 from "fhir/r4";

/** A status code as the registry stores it: short, code-shaped, nothing that can carry a name. */
const STATUS_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/u;

/** The value when it is a code this registry may store in the clear; null otherwise. */
export function statusCode(value: unknown): string | null {
  return typeof value === "string" && STATUS_CODE.test(value) ? value : null;
}

/**
The normalized field a type's status is served in. What `get_changes` checks
the policy-filtered item for: a rule that hides the field hides the status of
the change too.
*/
export function statusFieldOf(resourceType: string): string {
  switch (resourceType) {
    case "Condition":
    case "AllergyIntolerance": {
      return "clinicalStatus";
    }
    case "Goal": {
      return "lifecycleStatus";
    }
    default: {
      return "status";
    }
  }
}

function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

/** The first code-shaped `coding[].code` of a CodeableConcept. */
function conceptCode(concept: unknown): string | null {
  const codings = own(concept, "coding");
  if (!Array.isArray(codings)) return null;
  for (const coding of codings as unknown[]) {
    const code = statusCode(own(coding, "code"));
    if (code !== null) return code;
  }
  return null;
}

/** The resource's status as a stored code, or null when it has none this registry may keep. */
export function fhirStatus(resource: unknown): string | null {
  const type = own(resource, "resourceType");
  switch (type) {
    case "Condition":
    case "AllergyIntolerance": {
      return conceptCode(own(resource, "clinicalStatus"));
    }
    case "Goal": {
      return statusCode(own(resource, "lifecycleStatus"));
    }
    default: {
      return statusCode(own(resource, "status"));
    }
  }
}

/** Normalizing for a digest: no reference pool, no display name. */
const DIGEST_CTX: NormalizeCtx = { healthSystem: "", refs: mapResolver([]) };

const ABSOLUTE_HTTP = /^https?:\/\//iu;

/**
An attachment url as the digest sees it: an absolute http(s) url without its
query string or fragment (a re-signed link to the same object is the same
link); a relative reference, or anything that is not such a url, unchanged.
*/
function stableUrl(value: string): string {
  if (!ABSOLUTE_HTTP.test(value)) return value;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return value;
  }
}

/** A url string made stable; anything else as it is. */
function stableUrlValue(value: unknown): unknown {
  return typeof value === "string" ? stableUrl(value) : value;
}

/** An attachment object with a string `url` made stable; anything else as it is. */
function stableAttachment(attachment: unknown): unknown {
  const url = own(attachment, "url");
  return typeof url === "string"
    ? { ...(attachment as Record<string, unknown>), url: stableUrl(url) }
    : attachment;
}

/** A raw DocumentReference `content` element with its `attachment.url` made stable. */
function stableContent(content: unknown): unknown {
  const attachment = own(content, "attachment");
  return attachment === undefined
    ? content
    : { ...(content as Record<string, unknown>), attachment: stableAttachment(attachment) };
}

/** When `record[key]` is an array, replace each element with `fix(element)`. */
function fixEach(
  record: Record<string, unknown>,
  key: string,
  fix: (value: unknown) => unknown,
): void {
  const list = record[key];
  if (Array.isArray(list)) record[key] = (list as unknown[]).map((value) => fix(value));
}

/**
The text a FHIR resource's change digest is taken over: its normalized item
as JSON, minus `lastUpdated`, the display name and what moves in an
attachment url (see the module comment). Null for something that is not a
resource.

A resource a normalizer cannot read (one missing an element it assumes) must
never fail the sync that is storing it, so it falls back to the resource's own
JSON without `meta`: coarser, but still blind to a rewritten `lastUpdated`,
and to a re-signed attachment url in the places the normalized item has one
(`content[].attachment.url`, `presentedForm[].url`).
*/
export function fhirDigestInput(resource: unknown): string | null {
  if (typeof own(resource, "resourceType") !== "string") return null;
  try {
    const normalized: Record<string, unknown> = {
      ...normalizeResource(resource as fhir4.FhirResource, DIGEST_CTX),
    };
    delete normalized.lastUpdated;
    delete normalized.healthSystem;
    // An Observation with no effective time: its `issued` may be the moment of
    // the search itself (see the module comment), so it is no part of the digest.
    if (normalized.resourceType === "Observation" && normalized.effective === undefined) {
      delete normalized.issued;
    }
    fixEach(normalized, "attachments", stableAttachment);
    fixEach(normalized, "presentedForm", stableAttachment);
    fixEach(normalized, "presentedFormRefs", stableUrlValue);
    return JSON.stringify(normalized);
  } catch {
    const rest: Record<string, unknown> = { ...(resource as Record<string, unknown>) };
    delete rest.meta;
    fixEach(rest, "content", stableContent);
    fixEach(rest, "presentedForm", stableAttachment);
    return JSON.stringify({ unnormalized: rest });
  }
}
