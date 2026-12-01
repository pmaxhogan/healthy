// The root `npm run build`, and the deploy gate (stack standard ci.deploy-on-main).
//
// Cloudflare Workers Builds deploys whatever its build command leaves behind, and
// it does not wait for the GitHub Actions run of the same commit. So when this
// script runs on Workers Builds (which sets WORKERS_CI=1) it runs the whole gate,
// `npm run check` (ascii, lint, typecheck, knip, the unit, SPA and workerd
// integration tests, and the worker build as its last step), and a red anything
// fails the build, so nothing is deployed. Everywhere else - a laptop, GitHub
// Actions - it is exactly the old `npm run build -w worker`.
//
// There is no recursion: `npm run check` ends in `npm run build -w worker`, the
// worker's own script, never this root one. HEALTHY_GATE_RUNNING is a belt for
// the day someone changes that: the gate's own child runs as a plain build.
import { spawnSync } from "node:child_process";

const onWorkersBuilds = process.env.WORKERS_CI === "1" && process.env.HEALTHY_GATE_RUNNING !== "1";
const args = onWorkersBuilds ? ["run", "check"] : ["run", "build", "-w", "worker"];

if (onWorkersBuilds) {
  console.log("build: Workers Builds detected, running the full gate before anything can deploy");
}

// Run npm through its own entry script when we were started by npm, so no shell
// is involved on any platform.
const npmCli = process.env.npm_execpath;
const [command, commandArgs] = npmCli ? [process.execPath, [npmCli, ...args]] : ["npm", args];
const result = spawnSync(command, commandArgs, {
  stdio: "inherit",
  env: { ...process.env, HEALTHY_GATE_RUNNING: "1" },
});

if (onWorkersBuilds && result.status !== 0) {
  console.error("build: the gate failed, so there is nothing to deploy");
}
process.exit(result.status ?? 1);
