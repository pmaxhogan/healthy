/**
When a cron expression next fires, in UTC.

Pure, so the MCP can tell an assistant when the next hourly sync and the next
full refresh are due without importing the scheduler. It reads only the shapes
`worker/wrangler.jsonc` uses: a minute that is a number or `*` `/` step, an hour
that is `*` or a comma list, and `*` for the day, month and weekday. Anything else
throws, so a schedule this cannot read fails loudly (a unit test runs it over the
real constants) instead of answering with a wrong time.
*/

const MINUTE_SECONDS = 60;
const HOUR_SECONDS = 3600;

/** The values one cron field names, within `[0, limit)`. */
function valuesOf(field: string, limit: number): number[] {
  const every = /^\*\/(\d+)$/u.exec(field);
  const step = every?.[1];
  if (field === "*" || step !== undefined) {
    const by = step === undefined ? 1 : Number(step);
    if (by < 1) throw new Error(`unsupported cron step: ${field}`);
    return Array.from({ length: Math.ceil(limit / by) }, (_, index) => index * by);
  }
  const values = field.split(",").map(Number);
  if (values.some((value) => value < 0 || value >= limit || !Number.isSafeInteger(value))) {
    throw new Error(`unsupported cron field: ${field}`);
  }
  return values;
}

/**
The first instant strictly after `nowSeconds` (unix seconds) that `cron` fires,
as unix seconds. Throws for an expression outside the shapes above.
*/
export function nextCronRun(cron: string, nowSeconds: number): number {
  const fields = cron.trim().split(/\s+/u);
  const [minuteField = "", hourField = "", ...rest] = fields;
  if (fields.length !== 5 || rest.some((field) => field !== "*")) {
    throw new Error(`unsupported cron expression: ${cron}`);
  }
  const minutes = valuesOf(minuteField, 60);
  const hours = new Set(valuesOf(hourField, 24));

  const hourStart = Math.floor(nowSeconds / HOUR_SECONDS) * HOUR_SECONDS;
  // Two days of hours is far more than any expression of these shapes needs.
  for (let offset = 0; offset <= 48; offset += 1) {
    const start = hourStart + offset * HOUR_SECONDS;
    if (!hours.has(new Date(start * 1000).getUTCHours())) continue;
    const due = minutes
      .map((minute) => start + minute * MINUTE_SECONDS)
      .filter((at) => at > nowSeconds);
    if (due.length > 0) return Math.min(...due);
  }
  throw new Error(`cron expression never fires: ${cron}`);
}
