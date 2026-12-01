// The coverage ratchet (stack standard test.coverage-ratchet, compare-job mode).
//
//   node scripts/coverage-compare.mjs <head-summary> <base-summary> [max-drop]
//
// Reads the json-summary files vitest writes for the PR head and for its base
// commit and fails when total line coverage fell by more than `max-drop`
// percentage points (default 0.5). A missing base summary (the base predates the
// coverage setup, or its run failed) makes the gate informational for that PR; a
// missing head summary is an error, because then nothing was measured.
import { appendFileSync, readFileSync } from "node:fs";

const [headPath, basePath, maxDropArg = "0.5"] = process.argv.slice(2);
if (headPath === undefined || basePath === undefined) {
  console.error("usage: coverage-compare.mjs <head-summary> <base-summary> [max-drop]");
  process.exit(2);
}
const maxDrop = Number.parseFloat(maxDropArg);

const read = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8")).total.lines.pct;
  } catch {
    return null;
  }
};
const head = read(headPath);
const base = read(basePath);

if (typeof head !== "number") {
  console.log(`::error::no coverage summary on the PR head (${headPath})`);
  process.exit(1);
}
if (typeof base !== "number") {
  console.log(
    `::warning::no coverage summary on the base commit, so the gate is informational (head ${String(head)}%)`,
  );
  process.exit(0);
}

// Percentages carry two decimals; round the difference so a drop of exactly the
// allowance is not tipped over by floating-point noise.
const delta = Math.round((head - base) * 100) / 100;
const sign = delta >= 0 ? "+" : "";
const line = `lines: base ${base.toFixed(2)}% -> head ${head.toFixed(2)}% (${sign}${delta.toFixed(2)} pp, allowed drop ${String(maxDrop)})`;
console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Coverage\n\n${line}\n`);
}
if (delta < -maxDrop) {
  console.log(`::error::coverage dropped more than ${String(maxDrop)} pp: ${line}`);
  process.exit(1);
}
