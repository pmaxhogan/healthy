/**
Worked `jq` examples, per tool, for each tool's `jq` argument description.

One generic example on every tool taught a model nothing about the fields
that tool actually returns, so each tool names its own: real field names off
that tool's items (`worker/src/fhir/normalize/types.ts`, the projections in
`worker/src/mcp/**`), doing the things a caller most often wants of that tool.

`satisfies Record<ToolName, ...>` makes a new tool without examples a compile
error, and `worker/test/unit/mcp/jq-examples.test.ts` runs every program here through
the real jq engine against the real tools over synthetic data, so an example
that stops compiling, or names a field an item no longer has, fails the build.

Nothing here may name a real health system, practitioner or value from a
record: the strings are published in every client's tool list.
*/

import type { ToolName } from "./tool-names.ts";

export const JQ_EXAMPLES = {
  get_health_summary: [
    '.[] | select(.kind == "count") | {healthSystem, resourceType, count}',
    '.[] | select(.kind == "recent" and .section == "labs") | {code, value, effective}',
    '.[] | select(.kind == "phone") | {section, lastUploadAt, time, systolic, diastolic, asleepMin}',
  ],
  get_changes: [
    '.[] | select(.kind == "new" or .kind == "new_message") | {type, label, at, tool, id}',
    '.[] | select(.kind == "status_changed") | {type, label, previousStatus, status, at}',
  ],
  list_health_systems: [
    ".[] | {healthSystem, healthSystemId, status, lastSyncAt}",
    '.[] | select(.status != "connected" or .needsReauthSince != null)',
    ".[] | select(.healthy == false) | {healthSystem, healthSystemId, problems}",
    "any(.[]; .healthy == false)",
  ],
  get_sync_status: [
    '.[] | select(.kind == "resource_sync" and .status != "ok" and .status != "unsupported") | {healthSystem, resourceType, status, lastError}',
    '.[] | select(.kind == "resource_sync") | select(any(.warnings[]; .severity != "info")) | {healthSystem, resourceType, warnings: [.warnings[] | select(.severity != "info")]}',
    String.raw`map(select(.kind == "resource_sync")) | group_by(.healthSystemId)[] | {healthSystem: .[0].healthSystem, notOk: [.[] | select(.status != "ok") | "\(.resourceType): \(.status)"]}`,
    '.[] | select(.kind == "alert" or .kind == "failing_streak" or (.kind == "health_system" and .healthy == false)) | {kind, healthSystem, what: (.alertKind // .check // (.problems | join(","))), since: (.openedAt // .firstFailedAt // .needsReauthSince // .lastFullRefreshAt)}',
    '.[] | select(.kind == "failing_streak") | {healthSystem, check, failures, firstFailedAt, lastErrorCode}',
    '.[] | select(.kind == "sync_activity") | {running, runningSince, lastRunFinishedAt, nextScheduledAt}',
    '.[] | select(.kind == "resource_sync" and .ageHours != null) | {healthSystem, resourceType, ageHours, hoursLeft: (.staleAfterHours - .ageHours)}',
  ],
  sync_health_systems: [
    ".[] | {healthSystem, sync, outcome, code, nextAllowedAt}",
    '.[] | select(.outcome != "started") | {healthSystem, outcome, code, nextAllowedAt}',
  ],
  refresh_messages: [".[] | {healthSystem, outcome, code, changed, refreshesLeft, nextAllowedAt}"],
  get_patient_profile: [".[] | {healthSystem, name, gender, address}"],
  get_appointments: [
    ".[] | {start, visitType, practitioner, department, telehealth, source}",
    '.[] | select(.start < "2026-12-01") | {start, practitioner, location: .location.name}',
  ],
  get_encounters: [
    ".[] | {start, visitType, status, department, practitioners: [.practitioners[].name]}",
    '.[] | select(.visitType | test("physical"; "i")) | {start, department}',
  ],
  get_conditions: [
    '.[] | select(.clinicalStatus == "active") | {code: .code.text, recorded, category}',
    '.[] | select(.code.text | test("allerg"; "i")) | {code: .code.text, onset, clinicalStatus}',
  ],
  get_medications: [
    '.[] | select(.status == "active") | {medication, dosageText, authoredOn, requester}',
    '.[] | select(.medication | test("amoxicillin"; "i")) | {authoredOn, status}',
  ],
  get_medication_fills: [
    ".[] | {medication, whenHandedOver, quantity, daysSupply}",
    "group_by(.medication)[] | {medication: .[0].medication, fills: length, lastFill: (map(.whenHandedOver) | max)}",
  ],
  get_allergies: [
    ".[] | {substance, criticality, clinicalStatus, reactions: [.reactions[].manifestation[]]}",
    '.[] | select(.criticality == "high") | .substance',
  ],
  get_immunizations: [
    ".[] | {vaccine, occurrence, status}",
    '.[] | select(.vaccine | test("influenza"; "i")) | .occurrence',
  ],
  get_lab_results: [
    '.[] | select(.effective >= "2026-01-01") | {code, value, referenceRange, interpretation, effective}',
    "group_by(.code)[] | max_by(.effective) | {code, value, effective}",
  ],
  get_vitals: [
    '.[] | select(.code | test("weight"; "i")) | {effective, value}',
    '.[] | select(.code | test("blood pressure"; "i")) | {effective, components}',
  ],
  get_social_history: [".[] | {code, value, effective}"],
  get_procedures: [
    ".[] | {code, performed, status, performers: [.performers[].name], reasons}",
    '.[] | select(.performed >= "2025-01-01") | .code',
  ],
  get_diagnostic_reports: [
    ".[] | {code, category, effective, conclusion}",
    ".[] | select(.conclusion != null) | {code, effective, conclusion}",
  ],
  get_documents: [
    '.[] | select(.date >= "2026-01-01") | {id, type, date}',
    '.[] | select(.type | test("progress"; "i")) | {id, date, author}',
  ],
  get_document_text: [
    ".[] | {id, chars}",
    '.[] | .text | test("follow"; "i")',
    ".[] | {id, pageCount, pages, code}",
  ],
  get_messages: [
    ".[] | {threadId, subject, lastMessageAt, messageCount, preview: .lastMessage.preview}",
    '.[] | select(.lastMessage.from.role == "practitioner") | {threadId, subject, lastMessageAt}',
    '.[] | select(.folder == "conversations" and .messageCount > 1) | {threadId, subject}',
  ],
  get_message_thread: [
    ".[] | .messages[] | {sent, from: .from.role, body}",
    '.[] | .messages[] | select(.body | test("refill"; "i")) | {id, sent, body}',
    ".[] | .messages[] | .attachments[] | {id, name, status, contentType}",
  ],
  get_message_attachment: [
    ".[] | {name, contentType, size, status, note}",
    ".[] | {name, pageCount, page, width, height, chars, code}",
  ],
  get_care_team: [".[] | {name, status, participants}", ".[] | .participants[] | {name, role}"],
  get_care_plans: ['.[] | select(.status == "active") | {title, period, activities}'],
  get_goals: [".[] | {description, lifecycleStatus, achievementStatus, targets, startDate}"],
  get_devices: [".[] | {type, manufacturer, model, udi, status}"],
  get_coverage: [".[] | {payor, type, status}"],
  get_service_requests: [
    ".[] | {code, status, occurrence, requester, reasons}",
    '.[] | select(.status == "active") | {code, occurrence}',
  ],
  get_referrals: [
    ".[] | {referralNumber, status, validFrom, validThrough, referredTo, services}",
    '.[] | select(.status == "open") | {specialty, validThrough, authorizationVisible}',
  ],
  get_portal_orders: [
    ".[] | {name, status, orderedAt, latestDate, orderedBy}",
    ".[] | select(.instructions != null) | {name, instructions}",
  ],
  get_portal_document_content: [
    ".[] | {kind, title, status, code, servedFrom, detectedType, pageCount, page}",
    ".[] | {title, chars, pages, code}",
  ],
  get_portal_documents: [
    ".[] | {kind, docType, title, date, unread, fetchable}",
    '.[] | select(.docType != null and (.docType | test("auth"; "i"))) | {docType, date, unread}',
  ],
  hc_coverage: [
    ".[] | {type, availability, recordCount, firstAt, lastAt, origins}",
    ".[] | select(.lastRecordFrom != null) | {type, lastAt, lastSyncAt, lastRecordFrom}",
  ],
  hc_sync_status: [
    '.[] | select(.kind == "device") | {healthSystem, status, lastUploadAt, hoursSinceUpload, phoneBacklog, queuedBatches, recentFailures}',
    '.[] | select(.kind == "device") | .recentUploads[] | select(.closed == false or .ended == "interrupted") | {startedAt, trigger, batches, ended}',
    '.[] | select(.kind == "type_sync") | {type, recordCount, backlog, backfillComplete, backfillOldestAt}',
  ],
  hc_records: [
    ".[] | {time: (.time // .start), origin, data}",
    '.[] | select(.origin | test("wearable")) | .data',
  ],
  hc_aggregate: [
    ".[] | select(.hasData) | {bucket, values, origins, method}",
    ".[] | [.bucket, .values[.field].sum]",
  ],
  hr_series: [".[] | [.t, .mean]", ".[] | select(.max > 120) | {t, max, origin}"],
  hr_events: [
    ".[] | {start, deltaBpm, peakBpm, timeToPeakS, context}",
    '.[] | select(.context != "exercise") | {start, baselineBpm, peakBpm}',
  ],
  sleep_sessions: [
    ".[] | {date, asleepMin, awakeMin, wearableWake, hrWake, restingHr}",
    ".[] | {date, deep: .stageMin.DEEP, rem: .stageMin.REM, hrv: .hrv.median}",
  ],
  exercise_sessions: [
    ".[] | {start, title, exerciseType, durationMin, hr, energy, distance}",
    ".[] | select(.likelyLeftRunning) | {start, end, durationMin, leftRunningReason}",
  ],
  blood_pressure: [
    '.[] | select(.kind == "session") | {start, systolic, diastolic, pulse, readingCount}',
    ".[] | .readings[]? | [.time, .systolic, .diastolic, .origin]",
  ],
  daily_summary: [
    ".[] | {date, steps, totalKcal, asleep: .sleep.asleepMin, restingHr, flags}",
    ".[] | select(.flags | length > 0) | {date, flags}",
  ],
  data_quality: [
    ".[] | {resourceType, kind, reason, date, at, hour}",
    "group_by(.kind)[] | {kind: .[0].kind, findings: length}",
  ],
  google_health_daily: [
    '.[] | select(.resourceType == "gh:DailyOxygenSaturation") | {date, averagePct, lowerBoundPct}',
    ".[] | select(.lowerBoundPct != null and .lowerBoundPct < 90) | {date, lowerBoundPct}",
  ],
} as const satisfies Record<ToolName, readonly string[]>;
