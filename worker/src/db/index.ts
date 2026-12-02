/**
The db layer's front door.

`makeRepos(ctx)` is the one thing the rest of the Worker constructs. Repos are
plain objects of closures over a `Ctx`, so a request handler builds them once
per request and a scheduled run builds them once per invocation -- there is no
shared mutable state to get wrong, and a test can hand them a different clock.

Nothing outside `worker/src/db/**` should import `crypto.ts` or touch a `*_enc`
column: the repos are what guarantee a sealed value is only ever opened with
the AAD it was sealed under.
*/

import { makeCtx } from "./client.ts";
import { makeAlertsRepo } from "./repos/alerts.ts";
import { makeCalendarEventsRepo } from "./repos/calendar-events.ts";
import { makeConnectionsRepo } from "./repos/connections.ts";
import { makeCronHeartbeatsRepo } from "./repos/cron-heartbeats.ts";
import { makeDevicesRepo } from "./repos/devices.ts";
import { makeFhirCacheRepo } from "./repos/fhir-cache.ts";
import { makeFhirSyncStateRepo } from "./repos/fhir-sync-state.ts";
import { makeGoogleAccountRepo } from "./repos/google-account.ts";
import { makeGoogleHealthRepo } from "./repos/google-health.ts";
import { makeHcIngestQueueRepo } from "./repos/hc-ingest-queue.ts";
import { makeHcStatusRepo } from "./repos/hc-status.ts";
import { makeHealthSystemsRepo } from "./repos/health-systems.ts";
import { makeItemChangesRepo } from "./repos/item-changes.ts";
import { makeLoginAttemptsRepo } from "./repos/login-attempts.ts";
import { makeMailInboxRepo } from "./repos/mail-inbox.ts";
import { makeMailRejectionsRepo } from "./repos/mail-rejections.ts";
import { makeMcpAuditRepo } from "./repos/mcp-audit.ts";
import { makeMcpMessageRefreshesRepo } from "./repos/mcp-message-refreshes.ts";
import { makeMcpPolicyRepo } from "./repos/mcp-policy.ts";
import { makeMcpSyncRequestsRepo } from "./repos/mcp-sync-requests.ts";
import { makeOAuthStatesRepo } from "./repos/oauth-states.ts";
import { makePortalAccountsRepo } from "./repos/portal-accounts.ts";
import { makePortalDocumentFilesRepo } from "./repos/portal-document-files.ts";
import { makePortalMessageAttachmentsRepo } from "./repos/portal-message-attachments.ts";
import { makePortalMessagesRepo } from "./repos/portal-messages.ts";
import { makePortalPagesRepo } from "./repos/portal-pages.ts";
import { makePortalVisitsRepo } from "./repos/portal-visits.ts";
import { makeRunLogRepo } from "./repos/run-log.ts";
import { makeSyncFailuresRepo } from "./repos/sync-failures.ts";

import type { Env } from "../env.ts";
import type { Ctx, CtxOptions } from "./client.ts";

export function makeRepos(ctx: Ctx) {
  return {
    ctx,
    healthSystems: makeHealthSystemsRepo(ctx),
    connections: makeConnectionsRepo(ctx),
    google: makeGoogleAccountRepo(ctx),
    googleHealth: makeGoogleHealthRepo(ctx),
    oauthStates: makeOAuthStatesRepo(ctx),
    fhirCache: makeFhirCacheRepo(ctx),
    fhirSyncState: makeFhirSyncStateRepo(ctx),
    itemChanges: makeItemChangesRepo(ctx),
    calendarEvents: makeCalendarEventsRepo(ctx),
    alerts: makeAlertsRepo(ctx),
    cronHeartbeats: makeCronHeartbeatsRepo(ctx),
    mailRejections: makeMailRejectionsRepo(ctx),
    syncFailures: makeSyncFailuresRepo(ctx),
    mcpAudit: makeMcpAuditRepo(ctx),
    mcpMessageRefreshes: makeMcpMessageRefreshesRepo(ctx),
    mcpPolicy: makeMcpPolicyRepo(ctx),
    mcpSyncRequests: makeMcpSyncRequestsRepo(ctx),
    runLog: makeRunLogRepo(ctx),
    loginAttempts: makeLoginAttemptsRepo(ctx),
    portalAccounts: makePortalAccountsRepo(ctx),
    portalVisits: makePortalVisitsRepo(ctx),
    portalMessages: makePortalMessagesRepo(ctx),
    portalMessageAttachments: makePortalMessageAttachmentsRepo(ctx),
    portalPages: makePortalPagesRepo(ctx),
    portalDocumentFiles: makePortalDocumentFilesRepo(ctx),
    mailInbox: makeMailInboxRepo(ctx),
    devices: makeDevicesRepo(ctx),
    hcIngestQueue: makeHcIngestQueueRepo(ctx),
    hcStatus: makeHcStatusRepo(ctx),
  };
}

export type Repos = ReturnType<typeof makeRepos>;

/** Build a Ctx and its repos in one step. What a request handler calls. */
export function reposFor(db: D1Database, env: Env, options: CtxOptions = {}): Repos {
  return makeRepos(makeCtx(db, env, options));
}
