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

/**
The text a FHIR resource's change digest is taken over: its normalized item
as JSON, minus `lastUpdated` (see the module comment). Null for something that
is not a resource.

A resource a normalizer cannot read (one missing an element it assumes) must
never fail the sync that is storing it, so it falls back to the resource's own
JSON without `meta`: coarser, but still blind to a rewritten `lastUpdated`.
*/
export function fhirDigestInput(resource: unknown): string | null {
  if (typeof own(resource, "resourceType") !== "string") return null;
  try {
    const normalized: Record<string, unknown> = {
      ...normalizeResource(resource as fhir4.FhirResource, DIGEST_CTX),
    };
    delete normalized.lastUpdated;
    delete normalized.healthSystem;
    return JSON.stringify(normalized);
  } catch {
    const rest: Record<string, unknown> = { ...(resource as Record<string, unknown>) };
    delete rest.meta;
    return JSON.stringify({ unnormalized: rest });
  }
}
