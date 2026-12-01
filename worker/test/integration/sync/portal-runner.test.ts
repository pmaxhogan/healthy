// The PortalSignInRunner Durable Object's own guard against signing in twice
// for one button press. The sign-in steps themselves are driven (through the
// API's port) by `test/integration/api/portal.test.ts`; here the job is stored
// directly, so no portal is reached at all.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { nowSeconds } from "../../../src/lib/time.ts";

import { resetSyncDb } from "./helpers.ts";

beforeEach(resetSyncDb);

const HEALTH_SYSTEM = "01HEALTHSYSTEMFORARUNNERTEST";

type RunnerStub = ReturnType<typeof env.PORTAL_SIGNIN.getByName>;

async function storedJob(stub: RunnerStub): Promise<unknown> {
  return runInDurableObject(stub, (_instance, state) => state.storage.get("job"));
}

describe("PortalSignInRunner", () => {
  it("ends a job whose login was begun by an invocation that died, without logging in again", async () => {
    const stub = env.PORTAL_SIGNIN.getByName(`runner-${crypto.randomUUID()}`);
    // What a redelivered alarm finds: the mark written before the login, and the
    // job still at `begin` because the invocation never got further.
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put("job", {
        healthSystemId: HEALTH_SYSTEM,
        kind: "sign_in",
        step: "begin",
        sendCodeAt: null,
        polls: 0,
        startedAt: nowSeconds() - 30,
        thenSync: false,
        loginStartedAt: nowSeconds() - 20,
      });
      await state.storage.put("signin_lock", { heldAt: nowSeconds() - 30, holder: "job" });
      await state.storage.setAlarm(Date.now());
    });

    await runDurableObjectAlarm(stub);

    expect(await storedJob(stub)).toBeUndefined();
    expect(await stub.state()).toMatchObject({
      phase: "failed",
      code: "portal_signin_interrupted",
    });
    // That code, and not the one opening a session for an account that does not
    // exist would have thrown: nothing past the mark ran. The gate is free again.
    expect(await stub.acquireSignIn("cron")).toBe(true);
  });

  it("drops the job and the gate before recording a failed step", async () => {
    const stub = env.PORTAL_SIGNIN.getByName(`runner-${crypto.randomUUID()}`);
    // A health system with no portal account: opening the session throws.
    expect(await stub.start(HEALTH_SYSTEM, "sign_in")).toStrictEqual({ started: true });
    await runDurableObjectAlarm(stub);

    expect(await storedJob(stub)).toBeUndefined();
    expect(await stub.state()).toMatchObject({ phase: "failed" });
    expect(await stub.acquireSignIn("cron")).toBe(true);
  });
});
