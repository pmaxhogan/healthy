import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import vue from "@vitejs/plugin-vue";
import { configDefaults, defineConfig } from "vitest/config";

import type { Plugin } from "vite";

const shared = fileURLToPath(new URL("shared", import.meta.url));
const unpdfStub = fileURLToPath(new URL("test/integration/stubs/unpdf-stub.ts", import.meta.url));

// wrangler.jsonc publishes ./dist as the ASSETS binding. Miniflare resolves
// that path when it loads the config, and `npm run check` runs the tests before
// the build, so on a clean checkout the directory does not exist yet. Creating
// it empty is cheaper than reordering `check` away from the fail-fast order
// (lint and typecheck first).
mkdirSync("dist", { recursive: true });

// Read once here, in Node, and hand the parsed statements to the integration
// worker as a binding: the test runtime has no filesystem to read migrations
// from. worker/test/integration/setup.ts applies them per test file.
const migrations = await readD1Migrations(fileURLToPath(new URL("migrations", import.meta.url)));

/**
Dummy values for every secret in `worker/src/env.ts`, bound into the integration
runtime.

This is a safety fix, not a convenience. The pool loads `wrangler.jsonc` the way
`wrangler dev` does, which includes reading the developer's real `.dev.vars` into
`env` -- so a test helper that spreads `...env` (several do, to get the real D1
and Durable Object bindings) silently picks up the operator's real Trello token,
Google client secret and `DATA_KEY`. Nothing in the suite needs them, and a test
that asserted on one, logged one, or sent one to a stubbed upstream would put a
live credential somewhere it does not belong.

`miniflare.bindings` is applied after the config is read, so these win. Every name
in `Env` is listed even where no test reads it: the point is that the real value
cannot be present, and a secret added to `Env` without a line here is a gap.
`worker/test/integration/env.test.ts` asserts that this is in force.

`DEV_MODE` is "false", matching wrangler.jsonc and production: a test that needs
the Access gate relaxed builds its own env and passes it to `app.fetch`, which is
what every suite here already does.

`DATA_KEY` is generated per run rather than written down. A committed AES key is
indistinguishable from a leaked one to every scanner that will read this
repository, and the tests only need the key to be valid, not to be stable.
*/
const TEST_SECRETS: Record<string, string> = {
  DEV_MODE: "false",
  CF_ACCESS_TEAM_DOMAIN: "test-team.cloudflareaccess.test",
  CF_ACCESS_AUD: "test-access-aud",
  CF_ACCESS_ALLOWED_EMAIL: "owner@example.test",
  // Not a usable hash: the format is `pbkdf2$sha256$<iterations>$<salt>$<hash>`,
  // and this deliberately is not one, so nothing can log in with it by accident.
  PASSWORD_HASH: "test-password-hash",
  SESSION_SECRET: "test-session-secret",
  DATA_KEY: randomBytes(32).toString("base64"),
  GOOGLE_CLIENT_ID: "test-client",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  EPIC_CLIENT_ID_PROD: "test-epic-prod",
  EPIC_CLIENT_ID_NONPROD: "test-epic-nonprod",
  MODMED_CLIENT_ID: "test-modmed",
  // Generated for the same reason DATA_KEY is.
  EPIC_ORG_SECRET_KEY: randomBytes(32).toString("base64"),
  TRELLO_KEY: "test-key",
  TRELLO_TOKEN: "test-token",
  TRELLO_MUST_LIST_ID: "test-must-list",
  TRELLO_DONE_LIST_ID: "test-done-list",
};

/**
`import module from "./x.wasm"` in plain Node, the way wrangler bundles it for
workerd: a compiled, not-yet-instantiated `WebAssembly.Module`. Vite has no
such rule of its own, and the MCP tools reach the jq engine
(worker/src/mcp/jq/engine.ts) through `respond()`, so the unit suite needs it.
*/
function wasmModule(): Plugin {
  return {
    name: "healthy:wasm-module",
    enforce: "pre",
    load(id) {
      const file = id.split("?", 1)[0] ?? id;
      return file.endsWith(".wasm")
        ? `import { readFileSync } from "node:fs";\n` +
            `export default new WebAssembly.Module(readFileSync(${JSON.stringify(file)}));\n`
        : null;
    },
  };
}

// Vitest pipes the stdout and stderr of every forked test worker into this
// process's own. When output is not a terminal (CI, `npm run check > log`, a
// pipe) those are file-backed streams, and each live worker adds four listeners
// to each of them. Node warns at more than ten, which is a handful of workers,
// so a full run printed `MaxListenersExceededWarning` eight times. It is not a
// leak: the listeners are removed as the workers exit. Allow one worker per
// core for each of the four projects, which is the most that can be alive at
// once, instead of silencing the warning.
for (const stream of [process.stdout, process.stderr]) {
  stream.setMaxListeners(Math.max(stream.getMaxListeners(), availableParallelism() * 4));
}

/**
The integration files that read a PDF, and so need the real PDF reader (`unpdf`).

Every other integration file runs against a stub of it. A Worker isolate whose
module graph reaches the reader (every one does, through the MCP tools' dynamic
import) costs about 60 MB more, and a full suite's isolates share one workerd
process: with the reader in all of them the process died about thirty files in
("Worker exited unexpectedly") even though each file passed alone. Only these
files import it for real, in their own project, which is small enough not to.
A new integration test that reads a PDF belongs on this list.
*/
const PDF_FILES = ["test/integration/render/render.test.ts", "test/integration/pdf/*.test.ts"];

/**
One real-workerd project: real D1, real Durable Objects, driven from wrangler.jsonc
so the tests and the deployment cannot drift.
*/
function integrationProject(options: {
  name: string;
  include?: string[];
  exclude?: string[];
  alias: Record<string, string>;
}) {
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // The dummy secrets come last so they override anything the
          // config (or the operator's .dev.vars) supplied. See TEST_SECRETS.
          bindings: { TEST_MIGRATIONS: migrations, ...TEST_SECRETS },
        },
      }),
    ],
    resolve: { alias: { "@shared": shared, ...options.alias } },
    test: {
      name: options.name,
      include: options.include ?? ["test/integration/**/*.test.ts"],
      ...(options.exclude !== undefined && { exclude: options.exclude }),
      setupFiles: ["./test/integration/setup.ts"],
      // Not a matter of taste: with interception on, a test file can hang
      // for ever after its last test has passed.
      //
      // Vitest turns every `console.*` call into an RPC to the main
      // process and, when a file is done, waits for every such call to be
      // answered before it reports the file finished. The pool sends those
      // RPCs over a WebSocket owned by its runner object, and a line
      // logged from inside another Durable Object (an alarm of
      // `HcIngestRunner` or `FullRefreshRunner`, say) cannot use that
      // socket: the pool (seen in @cloudflare/vitest-pool-workers 0.22.0)
      // catches the "I/O on behalf of a different Durable Object" error
      // and holds the line back until the runner next sends something. If the alarm logs
      // after the runner's last message, nothing is ever sent again: the
      // file waits on an answer to a line that never left, at 0% CPU,
      // with no timeout. An alarm chain still working when the last test
      // returns is exactly that.
      //
      // Uninstrumented, `console.*` is workerd's own and Miniflare prints
      // it, so the lines still appear; they are just not grouped under the
      // test that caused them. Drop this once the pool flushes held lines
      // by itself.
      disableConsoleIntercept: true,
      // Off for the workerd projects, on purpose. With Vitest's on-disk module
      // cache on (its default), a worker that starts after the graph is warm
      // asks once for every module its files import (`fetchWarmModules`), and
      // the Workers pool, whose isolate cannot read the cache directory, inlines
      // all of that code into ONE WebSocket message. workerd refuses a message
      // over 32 MiB (close code 1009, "Message is too large") and the whole
      // pool dies ("Worker exited unexpectedly"). The integration graph alone
      // is about 30 MB, and with the PDF reader (7.4 MB) it is about 38 MB, so
      // whichever file happened to start late enough crashed: it took down CI
      // on 2026-12-02 and passed on a faster machine by timing alone. Without
      // the cache, every module is its own message (the largest, the PDF
      // reader, about 7.4 MB).
      fsModuleCache: false,
    },
  };
}

export default defineConfig({
  resolve: { alias: { "@shared": shared } },
  test: {
    // Coverage (`npm run test:coverage`). Istanbul, not V8: the integration
    // project runs in workerd, where V8's native coverage is not available (the
    // Workers Vitest docs, "Known issues"), and one provider serves every project,
    // so the unit and SPA projects are instrumented the same way. The number covers
    // Worker and shared source (the SPA in ui/ is reached only through the spa
    // project's tests and is left out of the denominator on purpose: its glue is
    // Vue templates). The vendored jq engine is generated and is left out.
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts", "shared/**/*.ts"],
      exclude: ["src/mcp/jq/vendor/**", "**/*.d.ts"],
      reporter: ["text-summary", "json-summary", "cobertura"],
      reportsDirectory: "./coverage",
    },
    projects: [
      {
        // Plain Node. Everything that is pure logic and does not need a Worker
        // runtime lives here, because it runs an order of magnitude faster.
        plugins: [wasmModule()],
        resolve: { alias: { "@shared": shared } },
        test: {
          name: "unit",
          environment: "node",
          include: ["test/unit/**/*.test.ts"],
        },
      },
      {
        // The Vue SPA's component and helper tests. A browser-shaped DOM
        // (happy-dom) but no Worker runtime: these exercise worker/ui/** against
        // mocked fetch responses, so they stay in the same speed class as
        // `unit`. They live under worker/test/spa/ rather than worker/test/unit/spa/ so the
        // `unit` project's glob does not also pick them up and run them in a
        // DOM-less Node environment.
        plugins: [vue()],
        resolve: { alias: { "@shared": shared } },
        test: {
          name: "spa",
          environment: "happy-dom",
          include: ["test/spa/**/*.test.ts"],
        },
      },
      integrationProject({
        name: "integration",
        // Everything but the PDF files. The PDF reader is stubbed here, see
        // `PDF_FILES` below for why.
        exclude: [...configDefaults.exclude, ...PDF_FILES],
        alias: { unpdf: unpdfStub },
      }),
      integrationProject({ name: "integration-pdf", include: PDF_FILES, alias: {} }),
    ],
  },
});
