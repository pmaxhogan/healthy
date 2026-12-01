/**
Builds the title and Markdown body for the Trello cards about a silence: a cron
schedule that stopped, a phone that stopped uploading, a verification code that
never got through the mail intake, a phone's uploads that stopped being applied.

Pure formatting, like `reconnect.ts`: no fetch, no D1, no Env. `deviceName` is
user data -- the name the owner gave a phone, which the parked-uploads card
already carries -- and this module only ever puts it into the returned strings;
it never logs anything itself.

What a card may say: what has gone quiet, since when (UTC, labelled), the
threshold that was crossed, the stable code, and where to look. Never a health
system name (the mail card does not say which portal was waiting), never a
sender, never an id: links are paths on this app's own origin.
*/

/** Which silence, and what the card needs to describe it. */
export type SilenceCardInput =
  | {
      kind: "cron_stale";
      /** `hourly`, `full_refresh` or `portal_keepalive`. */
      schedule: string;
      /** `cron_not_firing` or `cron_not_finishing`. */
      reasonCode: string;
      /** How long it was allowed to be quiet. */
      thresholdHours: number;
      occurredAt: Date;
      pageUrl: string;
    }
  | {
      kind: "hc_upload_stale";
      deviceName: string;
      thresholdHours: number;
      occurredAt: Date;
      pageUrl: string;
    }
  | {
      kind: "mail_rejected";
      /** `mail_not_allowed`, `mail_parse_failed` or `mail_too_large`. */
      reasonCode: string;
      occurredAt: Date;
      pageUrl: string;
    }
  | {
      kind: "hc_stuck";
      deviceName: string;
      occurredAt: Date;
      pageUrl: string;
    };

export interface SilenceCard {
  title: string;
  description: string;
}

const MAX_DESCRIPTION_LENGTH = 900;
/** Keeps an owner-chosen name from blowing the card budget on its own. */
const MAX_NAME_LENGTH = 80;
/** A code is short by construction; this bounds it regardless. */
const MAX_CODE_LENGTH = 80;

function clamp(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}\u{2026}` : text;
}

function formatOccurredAt(occurredAt: Date): string {
  return `${occurredAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** What a cron schedule is called on a card. */
const SCHEDULE_NAMES: Readonly<Record<string, string>> = {
  hourly: "hourly sync",
  full_refresh: "four-hourly full refresh",
  portal_keepalive: "ten-minute portal keepalive",
};

function hours(value: number): string {
  return value === 1 ? "1 hour" : `${String(value)} hours`;
}

function open(pageUrl: string): string {
  return `1. Open ${pageUrl} (sign in with Cloudflare Access, then the Healthy password) to see where it stands now.`;
}

function cronCard(input: Extract<SilenceCardInput, { kind: "cron_stale" }>): SilenceCard {
  const name = SCHEDULE_NAMES[input.schedule] ?? "a scheduled job";
  const notFinishing = input.reasonCode === "cron_not_finishing";
  const title = notFinishing
    ? `Healthy's ${name} keeps being cut off`
    : `Healthy's ${name} has stopped running`;
  const why = notFinishing
    ? `Noticed ${formatOccurredAt(input.occurredAt)}: the ${name} has started three times in a row without finishing (${clamp(input.reasonCode, MAX_CODE_LENGTH)}). Something in it is being stopped before the end, every time.`
    : `Noticed ${formatOccurredAt(input.occurredAt)}: the ${name} has not started for more than ${hours(input.thresholdHours)} (${clamp(input.reasonCode, MAX_CODE_LENGTH)}).`;
  const steps = [
    open(input.pageUrl),
    `2. In the Cloudflare dashboard, check the Worker's cron triggers and its logs for that schedule (look for cron.received and cron.step_failed).`,
    `3. Done - this card completes itself once the schedule runs to the end again.`,
  ].join("\n");
  return { title, description: clamp(`${why}\n\n${steps}`, MAX_DESCRIPTION_LENGTH) };
}

function uploadCard(input: Extract<SilenceCardInput, { kind: "hc_upload_stale" }>): SilenceCard {
  const name = clamp(input.deviceName, MAX_NAME_LENGTH);
  const title = `No uploads from ${name} for over ${hours(input.thresholdHours)}`;
  const why = `Noticed ${formatOccurredAt(input.occurredAt)}: ${name} has not uploaded to Healthy for more than ${hours(input.thresholdHours)} (hc_upload_stale). A phone that is off or out of signal does this; one that stays quiet longer may have lost its permissions or its pairing.`;
  const steps = [
    open(input.pageUrl),
    `2. On the phone, open the Healthy app: check it is still paired, that Health Connect permissions are granted, and press "Sync now".`,
    `3. Done - this card completes itself within ten minutes of the next upload. The threshold is the hc_upload_stale_hours setting.`,
  ].join("\n");
  return { title, description: clamp(`${why}\n\n${steps}`, MAX_DESCRIPTION_LENGTH) };
}

function mailCard(input: Extract<SilenceCardInput, { kind: "mail_rejected" }>): SilenceCard {
  const code = clamp(input.reasonCode, MAX_CODE_LENGTH);
  const title = "A verification code may have been refused by Healthy's mail intake";
  const why = `At ${formatOccurredAt(input.occurredAt)} a patient-portal sign-in waited for its emailed code and none arrived, while inbound mail was being refused (${code}). The code was most likely that mail.`;
  const steps = [
    open(input.pageUrl),
    `2. Check that the mail_sender_allowlist setting covers the domain the portal's code mail comes from, and that the forwarding to Healthy still works; then press "Sign in now".`,
    `3. Done - this card completes itself when the next verification code is received.`,
  ].join("\n");
  return { title, description: clamp(`${why}\n\n${steps}`, MAX_DESCRIPTION_LENGTH) };
}

function stuckCard(input: Extract<SilenceCardInput, { kind: "hc_stuck" }>): SilenceCard {
  const name = clamp(input.deviceName, MAX_NAME_LENGTH);
  const title = `Uploads from ${name} have stopped being applied`;
  const why = `Noticed ${formatOccurredAt(input.occurredAt)}: Healthy kept working through the uploads from ${name} without getting any further (hc_stuck), and has stopped trying on its own. Nothing was lost: the uploads are kept.`;
  const steps = [
    open(input.pageUrl),
    `2. Find the phone and read the state of its queue; the ten-minute cron wakes it again, and "Retry" there puts anything set aside back.`,
    `3. Done - this card completes itself as soon as the uploads move again.`,
  ].join("\n");
  return { title, description: clamp(`${why}\n\n${steps}`, MAX_DESCRIPTION_LENGTH) };
}

export function buildSilenceCard(input: SilenceCardInput): SilenceCard {
  switch (input.kind) {
    case "cron_stale": {
      return cronCard(input);
    }
    case "hc_upload_stale": {
      return uploadCard(input);
    }
    case "mail_rejected": {
      return mailCard(input);
    }
    default: {
      return stuckCard(input);
    }
  }
}
