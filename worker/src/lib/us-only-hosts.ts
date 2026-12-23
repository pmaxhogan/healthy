/**
The upstreams that only answer some Cloudflare locations.

A Worker's request leaves from whichever Cloudflare location the invocation runs
in, and Cloudflare runs a cron wherever it has spare capacity. ModMed answers
403 to several locations outside the United States (seen from 2026-12-23) while
the same request from a US location gets 200, so its hosts are listed here and
`outbound.ts` sends them out through the US.

Product domains only, matched by suffix: a practice's own subdomain never
appears in this file.
*/

const US_ONLY_DOMAINS: readonly string[] = [
  // The patient portal app and its API, one subdomain per practice.
  "modmedapp.com",
  // The portal's sign-in (Keycloak).
  "ema.md",
  // The certified FHIR API and its token endpoint, one subdomain per practice.
  "ema-api.com",
];

/** Whether a request to `url` has to leave from the United States. */
export function isUsOnlyUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return (
    protocol === "https:" &&
    US_ONLY_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
  );
}
