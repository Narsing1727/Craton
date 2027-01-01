// The free-disk guard of the local chunk store, and the Free plan's storage setting.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DiskFullError, FsStore } from "../src/storage/fs-store.ts";
import { createApp } from "../src/api/app.ts";
import { openDb } from "../src/db/db.ts";
import { sha256Hex } from "../src/core/fastcdc.ts";

const hash = (c: string) => c.repeat(64);

test("new chunks are refused when the disk is nearly full; stored ones stay readable and writable again is fine", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craton-room-"));
  try {
    await new FsStore(dir).put(hash("a"), Buffer.from("first"));
    const full = new FsStore(dir, Number.MAX_SAFE_INTEGER);
    await assert.rejects(full.put(hash("b"), Buffer.from("second")), DiskFullError);
    assert.equal(await full.has(hash("b")), false);
    assert.equal((await full.get(hash("a")))?.toString(), "first");
    await full.put(hash("a"), Buffer.from("first")); // already stored: needs no room
    const roomy = new FsStore(dir, 1);
    await roomy.put(hash("b"), Buffer.from("second"));
    assert.equal((await roomy.get(hash("b")))?.toString(), "second");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the API answers a push to a full disk with 507 storage_full", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craton-room-"));
  const db = await openDb(":memory:");
  try {
    const app = createApp({ db, store: new FsStore(dir, Number.MAX_SAFE_INTEGER) });
    const json = { "content-type": "application/json" };
    const signup = await app.request("/v1/auth/signup", { method: "POST", headers: json, body: JSON.stringify({ username: "rosa", email: "rosa@example.org", password: "a-very-long-password" }) });
    const { token } = (await signup.json()) as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    assert.equal((await app.request("/v1/repos", { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ name: "r", visibility: "private" }) })).status, 201);
    const piece = Buffer.alloc(40_000, 7);
    const res = await app.request(`/v1/repos/rosa/r/chunks/${sha256Hex(piece)}`, { method: "PUT", headers: auth, body: new Uint8Array(piece) });
    assert.equal(res.status, 507, await res.clone().text());
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "storage_full");
  } finally {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CRATON_FREE_STORAGE_GB sets the Free plan; nonsense falls back to 20", () => {
  const ask = (v?: string) =>
    Number(execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", `import(${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)}).then(m=>console.log(m.config.plans.free.storageBytes))`], { env: { ...process.env, CRATON_ENV_FILE: "", ...(v === undefined ? {} : { CRATON_FREE_STORAGE_GB: v }) } }).toString());
  assert.equal(ask(), 20 * 1024 ** 3);
  assert.equal(ask("1"), 1024 ** 3);
  assert.equal(ask("0.5"), 512 * 1024 ** 2);
  assert.equal(ask("lots"), 20 * 1024 ** 3);
  assert.equal(ask("-3"), 20 * 1024 ** 3);
});
