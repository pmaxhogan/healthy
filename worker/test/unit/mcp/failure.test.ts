// What a failure may say about itself.
//
// The property is the negative one again: whatever an error's message holds,
// none of it leaves `describeFailure`. What does leave is a constant from this
// codebase, an SQLite result-code name, a class name and function names.

import { describe, expect, it } from "vitest";

import { AppError } from "../../../src/lib/errors.ts";
import { describeFailure, isTransient } from "../../../src/mcp/failure.ts";

function readTheRecord(): never {
  throw new TypeError("Ada Rivers 1970-07-07: unexpected token at SUB-12345");
}

describe("describeFailure", () => {
  it.each([
    ["D1_ERROR: D1 DB is overloaded. Too many requests queued.", "d1_overloaded_queue"],
    ["D1_ERROR: D1 DB is overloaded. Requests queued for too long.", "d1_overloaded_wait"],
    [
      "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window",
      "d1_overloaded_resources",
    ],
    ["D1_ERROR: D1 DB is overloaded. Something this file has not met.", "d1_overloaded"],
    ["D1_ERROR: Too many API requests by single Worker invocation.", "d1_query_limit"],
    ["D1_ERROR: D1 DB's isolate exceeded its memory limit and was reset.", "d1_memory_reset"],
    ["D1_ERROR: Network connection lost.", "network_lost"],
    ["Too many subrequests.", "subrequest_limit"],
    ["Cannot perform I/O on behalf of a different request. I/O objects ...", "cross_request_io"],
    ["Durable Object is overloaded. Too many requests queued.", "durable_object_overloaded"],
    [
      "D1_ERROR: UNIQUE constraint failed: t.c: SQLITE_CONSTRAINT_UNIQUE",
      "sqlite:constraint_unique",
    ],
    ["D1_ERROR: something this file has never seen", "d1_other"],
    ["cannot read property 'x' of undefined", "unclassified"],
  ])("classifies %j as %s", (message, kind) => {
    expect(describeFailure(new Error(message)).kind).toBe(kind);
  });

  it("looks at what caused the error too", () => {
    const error = new Error("D1_ERROR", {
      cause: new Error("D1 DB is overloaded. Too many requests queued."),
    });
    expect(describeFailure(error).kind).toBe("d1_overloaded_queue");
  });

  it("knows which kinds pass by themselves", () => {
    for (const kind of ["d1_overloaded", "d1_overloaded_queue", "d1_reset", "network_lost"]) {
      expect(isTransient(kind), kind).toBe(true);
    }
    for (const kind of ["unclassified", "app:crypto", "sqlite:constraint_unique", "store"]) {
      expect(isTransient(kind), kind).toBe(false);
    }
  });

  it("names the app's own errors by their code", () => {
    expect(describeFailure(new AppError("crypto", "bad tag for row 12345")).kind).toBe(
      "app:crypto",
    );
    // The Health Connect store's own error class, by its name: importing it here
    // would pull the D1-typed store into this plain-Node project.
    const store = new Error("chunk_malformed");
    Object.defineProperty(store, "name", { value: "HcStoreError" });
    expect(describeFailure(store)).toMatchObject({ kind: "store", name: "HcStoreError" });
  });

  it("repeats nothing of the message, whatever it holds", () => {
    let failure = describeFailure(undefined);
    try {
      readTheRecord();
    } catch (error) {
      failure = describeFailure(error);
    }

    expect(failure.kind).toBe("unclassified");
    expect(failure.name).toBe("TypeError");
    expect(failure.at[0]).toBe("readTheRecord");
    const text = JSON.stringify(failure);
    for (const secret of ["Ada", "Rivers", "1970", "SUB-12345", "token"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("does not trust a name that is not an identifier", () => {
    const error = new Error("x");
    Object.defineProperty(error, "name", { value: "Ada Rivers" });
    expect(describeFailure(error).name).toBe("non_error");
    expect(describeFailure("a string").name).toBe("non_error");
    expect(describeFailure("a string").at).toStrictEqual([]);
  });
});
