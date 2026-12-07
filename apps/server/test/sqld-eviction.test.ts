/**
 * sqld keeps at most `--max-active-namespaces` namespaces loaded and answers a request for an
 * evicted one with a transient HTTP 404 (#129). Cosimo retries it; this drives more namespaces than
 * the server keeps loaded and expects no errors. Needs a sqld started with
 * `--max-active-namespaces 2` (COSIMO_TEST_SQLD_EVICT_URL/ADMIN, as in CI), else spawns one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectOrg } from "@cosimo/db";
import { LibsqlNamespaceProvisioner } from "../src/services/provisioning.ts";
import { DB_MODE } from "./harness.ts";

const COUNT = 30;

describe.skipIf(DB_MODE !== "sqld")("sqld namespace eviction", () => {
  let baseUrl = process.env.COSIMO_TEST_SQLD_EVICT_URL ?? "";
  let adminUrl = process.env.COSIMO_TEST_SQLD_EVICT_ADMIN ?? "";
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let dir: string | undefined;

  beforeAll(async () => {
    if (baseUrl && adminUrl) return;
    const port = 20000 + Math.floor(Math.random() * 20000);
    dir = mkdtempSync(join(tmpdir(), "cosimo-sqld-evict-"));
    proc = Bun.spawn(
      [
        process.env.SQLD_BIN ?? "sqld",
        "--db-path",
        join(dir, "data"),
        "--enable-namespaces",
        "--max-active-namespaces",
        "2",
        "--http-listen-addr",
        `127.0.0.1:${port}`,
        "--admin-listen-addr",
        `127.0.0.1:${port + 1}`,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    baseUrl = `http://localhost:${port}`;
    adminUrl = `http://127.0.0.1:${port + 1}`;
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
      } catch {}
      await Bun.sleep(100);
    }
  });

  afterAll(() => {
    proc?.kill();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("writes and reads across more namespaces than are kept loaded", async () => {
    const provisioner = new LibsqlNamespaceProvisioner({ adminUrl, baseUrl });
    const run = `ev${Date.now().toString(36)}`;
    const handles = [];
    const errors: unknown[] = [];
    for (let i = 0; i < COUNT; i++) {
      const { url } = await provisioner.createNamed(`${run}-${i}`);
      handles.push(connectOrg(url));
    }
    try {
      for (const [i, h] of handles.entries()) {
        try {
          await h.client.execute("create table t(x)");
          await h.client.execute({ sql: "insert into t(x) values (?)", args: [i] });
        } catch (e) {
          errors.push(e);
        }
      }
      for (let round = 0; round < 2; round++) {
        for (const [i, h] of handles.entries()) {
          try {
            const r = await h.client.execute("select x from t");
            expect(r.rows.map((row) => row.x)).toEqual([i]);
          } catch (e) {
            errors.push(e);
          }
        }
      }
      expect(errors).toEqual([]);
    } finally {
      for (const h of handles) h.close();
    }
  }, 120_000);
});
