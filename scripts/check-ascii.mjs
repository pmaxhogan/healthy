// Fails when a tracked text file contains a non-ASCII character (em and en
// dashes, smart quotes, arrows, ellipses). Run first by `npm run check`.
//
// Adapted from the stack template scripts/check-ascii (v2): it skips binary
// files and carries an explicit allowlist, because some Unicode here is the
// product, not prose. Runtime text in worker/src and worker/shared that needs a
// non-ASCII character writes it as a \uXXXX escape instead, so those folders are
// deliberately NOT allowlisted.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

// Binary formats, skipped by extension. Anything else containing a NUL byte is
// skipped too, so a new binary type never produces a false positive.
const BINARY = /\.(png|jpe?g|gif|ico|jar|keystore|jks|apk|zip|wasm)$/iu;

// Path globs (`*` within a segment, `**` across segments) where non-ASCII is
// legitimate. Every entry says why; keep this list short and specific.
const ALLOW = [
  {
    glob: "worker/ui/**",
    reason: "SPA display strings use real dashes, middle dots, ellipses and arrows as glyphs",
  },
  {
    glob: "worker/test/**",
    reason: "assert on those display strings and on Unicode handling (decoders, crypto, QR, emoji)",
  },
  {
    glob: "worker/data/**",
    reason: "epic-brands.json is generated weekly from Epic's own brand names",
  },
  {
    glob: "worker/src/mcp/jq/vendor/**",
    reason: "vendored jq engine and its licence, checked byte for byte against a manifest",
  },
  {
    glob: "android/gradlew",
    reason: "generated Gradle wrapper script (copyright sign and guillemets in its header)",
  },
];

const toRegExp = (glob) =>
  new RegExp(
    `^${glob
      .split("**")
      .map((part) =>
        part.replaceAll(/[$()+.?[\\\]^{|}]/gu, String.raw`\$&`).replaceAll("*", "[^/]*"),
      )
      .join(".*")}$`,
    "u",
  );
const allowed = ALLOW.map((entry) => ({ ...entry, re: toRegExp(entry.glob), hits: 0 }));

let listing;
try {
  listing = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 });
} catch (error) {
  // Workers Builds runs the gate from a checkout that may carry no usable .git.
  // The same check already ran in CI and the pre-push hook, so skip rather than
  // block a deploy; anywhere else a missing git is an error.
  if (process.env.WORKERS_CI !== "1") throw error;
  console.log("check-ascii: no git checkout on Workers Builds, skipped");
  process.exit(0);
}
const files = listing.split("\0").filter((file) => file !== "" && existsSync(file));

let bad = 0;
for (const file of files) {
  const entry = allowed.find((candidate) => candidate.re.test(file));
  if (entry) entry.hits += 1;
  if (BINARY.test(file)) continue;
  const text = readFileSync(file, "utf8");
  if (text.includes("\0") || entry) continue;
  text.split("\n").forEach((line, index) => {
    const match = /[^\x00-\x7f]/u.exec(line);
    if (match === null) return;
    bad += 1;
    const code = match[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
    console.log(
      `${file}:${String(index + 1)}: non-ASCII U+${String(code)}: ${line.trim().slice(0, 100)}`,
    );
  });
}

// An allowlist entry that no longer matches a file is stale: drop it.
const stale = allowed.filter((entry) => entry.hits === 0);
for (const entry of stale) console.log(`stale allowlist entry (matches no file): ${entry.glob}`);

if (bad > 0 || stale.length > 0) {
  if (bad > 0) {
    console.log(
      `${String(bad)} non-ASCII line(s). Use "-" for dashes and "..." and "->"; in runtime strings write a \\uXXXX escape.`,
    );
  }
  process.exit(1);
}
console.log(`ascii ok (${String(files.length)} files)`);
