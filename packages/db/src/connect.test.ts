import { expect, test } from "bun:test";
import { type Client, LibsqlError } from "@libsql/client";
import { connectOrg, isTransientNotFound, wrapClientWithRetry } from "./connect.ts";

const notFound = () => new LibsqlError("SERVER_ERROR: Server returned HTTP status 404", "SERVER_ERROR");

/** A stub client whose `execute` and `batch` throw `errors()` for the first `failures` calls. */
function stub(failures: number, errors: () => Error = notFound) {
  const calls = { execute: 0, batch: 0 };
  const client = {
    closed: false,
    async execute() {
      if (++calls.execute <= failures) throw errors();
      return { rows: [], ok: true };
    },
    async batch() {
      if (++calls.batch <= failures) throw errors();
      return [];
    },
    close() {},
  } as unknown as Client;
  return { client, calls };
}

test("isTransientNotFound matches only a sqld 404", () => {
  expect(isTransientNotFound(notFound())).toBe(true);
  expect(isTransientNotFound(new LibsqlError("SERVER_ERROR: HTTP status 500", "SERVER_ERROR"))).toBe(false);
  expect(isTransientNotFound(new LibsqlError("HTTP status 404", "OTHER"))).toBe(false);
  expect(isTransientNotFound(new Error("HTTP status 404"))).toBe(false);
});

test("execute and batch retry a 404 once", async () => {
  const { client, calls } = stub(1);
  const wrapped = wrapClientWithRetry(client);
  await wrapped.execute("select 1");
  await wrapped.batch(["select 1"]);
  expect(calls).toEqual({ execute: 2, batch: 2 });
});

test("an always-404 call fails after 5 attempts with the original error", async () => {
  const first = notFound();
  let n = 0;
  const { client, calls } = stub(99, () => (n++ === 0 ? first : notFound()));
  const err = await wrapClientWithRetry(client)
    .execute("select 1")
    .catch((e) => e);
  expect(calls.execute).toBe(5);
  expect(err).toBe(first);
});

test("other errors are not retried", async () => {
  const { client, calls } = stub(99, () => new LibsqlError("SQLITE_CONSTRAINT: nope", "SQLITE_CONSTRAINT"));
  await expect(wrapClientWithRetry(client).execute("select 1")).rejects.toThrow("SQLITE_CONSTRAINT");
  expect(calls.execute).toBe(1);
});

test("other members pass through with the real client as this", () => {
  const { client } = stub(0);
  const wrapped = wrapClientWithRetry(client);
  expect(wrapped.closed).toBe(false);
  expect(() => wrapped.close()).not.toThrow();
});

test("write() on a server handle re-runs fn after a 404", async () => {
  const handle = connectOrg("http://127.0.0.1:1");
  let calls = 0;
  const result = await handle.write(async () => {
    if (++calls === 1) throw notFound();
    return "ok";
  });
  expect(result).toBe("ok");
  expect(calls).toBe(2);
  handle.close();
});

test("a local handle never retries", async () => {
  const handle = connectOrg(":memory:");
  let calls = 0;
  await expect(
    handle.write(async () => {
      calls++;
      throw notFound();
    }),
  ).rejects.toThrow("HTTP status 404");
  expect(calls).toBe(1);
  handle.close();
});
