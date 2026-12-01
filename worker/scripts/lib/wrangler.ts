// One place that finds and runs this repository's wrangler, for the CLIs that
// write secrets and D1 rows (set-password, gen-data-key, epic-org-secret,
// set-health-system-secret, set-portal-credentials).
//
// It runs wrangler's own entry script with Node, from this repo's
// `node_modules`, rather than through `npx` with `shell: true`. Node refuses to
// spawn wrangler's `.cmd` shim on Windows without a shell, and a shell only
// copes with a command line made of single tokens: `d1 execute --command` takes
// a whole SQL string with spaces and quotes in it, which `cmd.exe` re-splits
// into several arguments. Invoking Node directly sidesteps the shell and its
// quoting on every platform: argv reaches wrangler exactly as this process
// built it.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const WRANGLER_BIN = path.join(
  path.dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
  "bin",
  "wrangler.js",
);

export interface RunWranglerOptions {
  /** Written to wrangler's stdin. Without it stdin is closed rather than inherited. */
  input?: string;
  /**
  True (the default) captures and returns stdout, which is where `--json`
  puts a result set. False lets wrangler's output reach the terminal and
  returns an empty string.
  */
  captureStdout?: boolean;
}

/**
Runs wrangler with `args` and returns its stdout. stderr is always inherited so
wrangler's own progress and auth prompts stay visible. Throws when wrangler
cannot start or exits non-zero.
*/
export function runWrangler(args: readonly string[], options: RunWranglerOptions = {}): string {
  const { input, captureStdout = true } = options;
  const result = spawnSync(process.execPath, [WRANGLER_BIN, ...args], {
    ...(input !== undefined && { input }),
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", captureStdout ? "pipe" : "inherit", "inherit"],
  });
  if (result.error) {
    throw new Error(`failed to run wrangler: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(`wrangler ${args.join(" ")} exited with ${String(result.status)}`);
  }
  return captureStdout ? result.stdout : "";
}
