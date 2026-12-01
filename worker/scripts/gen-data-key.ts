// Mints the AES-GCM-256 key used by the app-layer seal()/open() helpers.
//
//   npm run gen-data-key            # print a new key
//   npm run gen-data-key -- --put   # print it and upload as the DATA_KEY secret
//
// WARNING: rotating DATA_KEY makes every existing sealed column unreadable.
// There is no key-id in the envelope yet, so a rotation means re-authorising
// every health system and dropping the FHIR cache. Generate this once, at setup.

import { randomBytes } from "node:crypto";
import process from "node:process";

import { runWrangler } from "./lib/wrangler.ts";

const SECRET_NAME = "DATA_KEY";
const KEY_BYTES = 32;

const key = randomBytes(KEY_BYTES).toString("base64");
console.log(key);

if (!process.argv.includes("--put")) {
  console.error(`\nNot uploaded. Re-run with --put, or:  wrangler secret put ${SECRET_NAME}`);
  process.exit(0);
}

try {
  runWrangler(["secret", "put", SECRET_NAME], { input: key, captureStdout: false });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

console.error(`${SECRET_NAME} updated.`);
