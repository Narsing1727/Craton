// What only shows with files of gigabytes, tested with small stand-ins: a reader that keeps a fixed amount in memory, `add` that never holds the
// file, a push that leaves other branches' staged work alone, an integrity step that says what it did, and retries that do not replay damaged bytes.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { createApp } from "../src/api/app.ts";
import { openDb } from "../src/db/db.ts";
import { MemoryStore } from "../src/storage/chunk-store.ts";
import { BlobReader, chunkIndexAt, readChunksAhead } from "../src/services/chunks.ts";
import { decodedBytesHeld, openTiff, readPixel } from "../src/render/tiff.ts";
import { getCache } from "../src/cache/cache.ts";
import { chunkFile, objectBatches } from "../src/cli/files.ts";
import { PendingChunks } from "../src/cli/pending.ts";
import type { BlobObject } from "../src/core/objects.ts";
import type { Ctx } from "../src/services/context.ts";

const run = promisify(execFile);
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const tmp = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), "craton-large-"));
const cliPath = path.resolve(import.meta.dirname, "../src/cli/craton.ts");
let ctx: Ctx;
let app: ReturnType<typeof createApp>;
let http: ReturnType<typeof serve>;
let server = "";
let token = "";

const craton = async (cwd: string, ...args: string[]) =>
  (await run(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, ...args], { cwd, env: { ...process.env, CRATON_HOME: path.join(tmp, "home"), CRATON_TOKEN: token, CRATON_AUTHOR: "asha" } })).stdout;
const call = (method: string, p: string, body?: unknown, extra: Record<string, string> = {}) =>
  app.request(`/v1${p}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
async function working(name: string) {
  assert.equal((await call("POST", "/repos", { name, visibility: "private" })).status, 201);
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  await craton(dir, "init", ".");
  await craton(dir, "remote", "add", "origin", `${server}/asha/${name}`);
  return dir;
}

before(async () => {
  ctx = { db: await openDb(":memory:"), store: new MemoryStore() };
  app = createApp(ctx);
  await new Promise<void>((ready) => (http = serve({ fetch: app.fetch, port: 0 }, (at) => ((server = `http://localhost:${at.port}`), ready()))));
  const res = await app.request("/v1/auth/signup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "asha", email: "asha@example.org", password: "a-very-long-password" }) });
  token = ((await res.json()) as { token: string }).token;
});
after(async () => {
  await new Promise((done) => http.close(done));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("a reader gives the right bytes anywhere in a file and keeps a fixed amount of it in memory", async () => {
  const store = new MemoryStore();
  const parts = Array.from({ length: 160 }, () => randomBytes(256 * 1024)); // 40 MB
  const chunks = [];
  for (const p of parts) {
    await store.put(sha(p), Buffer.concat([Buffer.from([0]), p]));
    chunks.push({ hash: sha(p), size: p.length });
  }
  const all = Buffer.concat(parts);
  const reader = new BlobReader({ store } as unknown as Ctx, { type: "blob", size: all.length, sha256: sha(all), chunks } as BlobObject);
  const held = () => [...(reader as unknown as { cache: Map<number, Buffer> }).cache.values()].reduce((n, b) => n + b.length, 0);
  for (let at = 0; at < all.length; at += 1_000_003) {
    assert.ok((await reader.read(at, 700_000)).equals(all.subarray(at, at + 700_000)), `bytes at ${at}`);
    assert.ok(held() <= 16 * 1024 * 1024, `${held()} bytes held`);
  }
  // Two reads at once of the same and of different places, and the whole file in one read.
  const pair = await Promise.all([reader.read(5, 900_000), reader.read(5, 900_000), reader.read(30_000_000, 10)]);
  assert.ok(pair[0].equals(all.subarray(5, 900_005)) && pair[1].equals(pair[0]) && pair[2].equals(all.subarray(30_000_000, 30_000_010)));
  assert.ok((await reader.readAll()).equals(all));
  assert.ok(held() <= 16 * 1024 * 1024);
});

test("a download reads a few chunks ahead, in order, and a chunk that cannot be read ends it with an error", async () => {
  const parts = Array.from({ length: 40 }, (_, i) => Buffer.from(`part ${i} `));
  const inner = new MemoryStore();
  for (const p of parts) await inner.put(sha(p), Buffer.concat([Buffer.from([0]), p]));
  let now = 0, most = 0;
  const get = async (h: string) => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, Math.random() * 8)); // answers come back in any order
    now--;
    return inner.get(h);
  };
  const store = { kind: "s3", get } as unknown as MemoryStore;
  const list = parts.map((p) => ({ hash: sha(p), size: p.length }));
  const got: Buffer[] = [];
  for await (const c of readChunksAhead({ store } as unknown as Ctx, list, 6)) got.push(c);
  assert.equal(Buffer.concat(got).toString(), Buffer.concat(parts).toString());
  assert.equal(most, 6, "six at once, never more");
  await inner.delete(list[20].hash);
  let count = 0;
  await assert.rejects(async () => {
    for await (const _ of readChunksAhead({ store } as unknown as Ctx, list, 6)) count++;
  }, /Chunk bytes/);
  assert.equal(count, 20, "everything before the missing one was delivered");
});

test("looking all over several big rasters keeps a fixed amount of decoded pixels in memory", async () => {
  // A tiled, uncompressed 32-bit raster of 16 x 16 tiles of 1 MB, made up as it is read: each pixel's value is its tile's number.
  const side = 16, tile = 512, bytes = tile * tile * 4;
  const tags: [tag: number, type: number, n: number, value: number][] = [
    [256, 4, 1, side * tile], [257, 4, 1, side * tile], [258, 3, 1, 32], [259, 3, 1, 1], [262, 3, 1, 1], [277, 3, 1, 1], [284, 3, 1, 1],
    [322, 3, 1, tile], [323, 3, 1, tile], [324, 4, side * side, 1000], [325, 4, side * side, 3000], [339, 3, 1, 3],
  ];
  const head = Buffer.alloc(8192);
  head.write("II", 0, "latin1");
  head.writeUInt16LE(42, 2);
  head.writeUInt32LE(8, 4);
  head.writeUInt16LE(tags.length, 8);
  tags.forEach(([tag, type, n, value], i) => (head.writeUInt16LE(tag, 10 + i * 12), head.writeUInt16LE(type, 12 + i * 12), head.writeUInt32LE(n, 14 + i * 12), head.writeUInt32LE(value, 18 + i * 12)));
  for (let i = 0; i < side * side; i++) (head.writeUInt32LE(8192 + i * bytes, 1000 + i * 4), head.writeUInt32LE(bytes, 3000 + i * 4));
  const size = 8192 + side * side * bytes;
  const read = async (offset: number, length: number) => {
    if (offset < 8192) return head.subarray(offset, offset + length);
    const b = Buffer.alloc(length);
    new Float32Array(b.buffer, b.byteOffset, length / 4).fill((offset - 8192) / bytes);
    return b;
  };
  for (let f = 0; f < 3; f++) {
    const open = await openTiff(read, size);
    for (let i = 0; i < side * side; i++) assert.equal((await readPixel(open, (i % side) * tile + 5, Math.floor(i / side) * tile + 5)).value, i);
    assert.ok(decodedBytesHeld() <= 256 * 1024 * 1024, `${decodedBytesHeld()} bytes held`);
    // What was dropped is simply read again.
    assert.equal((await readPixel(open, 5, 5)).value, 0);
  }
  assert.ok(decodedBytesHeld() > 200 * 1024 * 1024, "and it is used");
});

test("the chunk holding an offset is found at the edges too", () => {
  const starts = [0, 10, 25, 70];
  for (const [offset, i] of [[0, 0], [9, 0], [10, 1], [24, 1], [25, 2], [69, 2], [70, 3], [5000, 3]]) assert.equal(chunkIndexAt(starts, offset), i, String(offset));
});

const record = (n: number) => ({ type: "blob", chunks: Array.from({ length: n }, (_, i) => ({ hash: sha(String(i)), size: 1 })) });

test("a push's records are split by size and by count, in order", () => {
  const objects = [record(20), record(20), record(200), record(1), ...Array.from({ length: 12 }, (_, i) => ({ type: "commit", i }))];
  const batches = [...objectBatches(objects, 4000, 5)];
  assert.deepEqual(batches.flat(), objects, "everything once, in the order given");
  assert.ok(batches.every((b) => b.length <= 5 && (b.length === 1 || JSON.stringify(b).length <= 4200)));
  assert.deepEqual([...objectBatches([])], []);
});

test("a file's chunks are handed over while it is read, and add up to the file", async () => {
  const data = randomBytes(20 * 1024 * 1024);
  const file = path.join(tmp, "stream.bin");
  fs.writeFileSync(file, data);
  fs.utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const whole = createHash("sha256");
  const cf = await chunkFile(file, (hash, bytes) => {
    assert.equal(sha(bytes), hash);
    whole.update(bytes);
  });
  assert.equal(whole.digest("hex"), sha(data));
  assert.equal(cf.blob.sha256, sha(data));
  assert.ok(cf.chunks.every((c) => !("data" in c)), "the bytes are not kept");
});

test("a small edit to a file stages only the edit, and the push sends the right bytes", async () => {
  const dir = await working("edit");
  const data = randomBytes(12 * 1024 * 1024);
  fs.writeFileSync(path.join(dir, "dem.bin"), data);
  await craton(dir, "add", ".");
  await craton(dir, "commit", "-m", "survey");
  await craton(dir, "push");
  data[6_000_000] ^= 0xff;
  fs.writeFileSync(path.join(dir, "dem.bin"), data);
  await craton(dir, "add", ".");
  const staged = new PendingChunks(path.join(dir, ".craton")).sizeOnDisk();
  assert.ok(staged > 0 && staged < 1.5 * 1024 * 1024, `${staged} bytes staged for a one-byte edit`);
  await craton(dir, "commit", "-m", "one byte");
  await craton(dir, "push");
  const back = Buffer.from(await (await call("GET", "/repos/asha/edit/raw/main/dem.bin")).arrayBuffer());
  assert.equal(sha(back), sha(data));
});

test("the record of a file of about 25 GB is accepted", async () => {
  // Refused for its missing chunks, not for its size.
  const long = { ...record(200_000), size: 200_000, sha256: sha("long") };
  assert.ok(JSON.stringify(long).length > 16 * 1024 * 1024);
  const res = await call("POST", "/repos/asha/edit/objects", { objects: [long] });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, "missing_chunks");
});

test("pushing one branch keeps the commits of another branch, and files staged but not committed", async () => {
  const dir = await working("branches");
  const file = (n: string) => path.join(dir, n);
  fs.writeFileSync(file("a.txt"), "base");
  await craton(dir, "add", ".");
  await craton(dir, "commit", "-m", "base");
  await craton(dir, "push");
  await craton(dir, "branch", "calib");
  await craton(dir, "switch", "calib");
  fs.writeFileSync(file("a.txt"), "calibrated, days of work");
  await craton(dir, "add", ".");
  await craton(dir, "commit", "-m", "calibration");
  await craton(dir, "switch", "main");
  fs.writeFileSync(file("b.txt"), "other work");
  await craton(dir, "add", ".");
  await craton(dir, "commit", "-m", "other");
  fs.writeFileSync(file("c.txt"), "staged, version one");
  await craton(dir, "add", ".");
  await craton(dir, "push");
  // The staged version is the one committed, even though the file has changed again since.
  fs.writeFileSync(file("c.txt"), "changed after staging");
  await craton(dir, "commit", "-m", "staged");
  await craton(dir, "push");
  assert.equal(await (await call("GET", "/repos/asha/branches/raw/main/c.txt")).text(), "staged, version one");
  fs.writeFileSync(file("c.txt"), "staged, version one");
  await craton(dir, "add", ".");
  await craton(dir, "switch", "calib");
  assert.equal(fs.readFileSync(file("a.txt"), "utf8"), "calibrated, days of work");
  await craton(dir, "push");
  assert.equal(await (await call("GET", "/repos/asha/branches/raw/calib/a.txt")).text(), "calibrated, days of work");
  assert.equal(new PendingChunks(path.join(dir, ".craton")).sizeOnDisk(), 0, "nothing left waiting once everything is pushed");
});

test("a clone picks up after one that was killed, and clears away its half-written file", async () => {
  const dir = path.join(tmp, "edit-clone");
  await assert.rejects(run(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, "clone", `${server}/asha/edit`, dir], { env: { ...process.env, CRATON_HOME: path.join(tmp, "home"), CRATON_TOKEN: token, CRATON_FAIL_AFTER_CHUNKS: "10" } }));
  const left = path.join(dir, "dem.bin.craton-999999999.tmp"); // a process id nothing can have
  const running = path.join(dir, `dem.bin.craton-${process.pid}.tmp`);
  for (const f of [left, running]) fs.writeFileSync(f, "half");
  assert.match(await craton(tmp, "clone", `${server}/asha/edit`, dir), /Resuming/);
  assert.ok(!fs.existsSync(left), "the abandoned copy is gone");
  assert.ok(fs.existsSync(running), "a copy whose process is running is left alone");
  const back = Buffer.from(await (await call("GET", "/repos/asha/edit/raw/main/dem.bin")).arrayBuffer());
  assert.equal(sha(fs.readFileSync(path.join(dir, "dem.bin"))), sha(back));
});

test("the integrity step says what it checked of a file too large to read back, and fails when a chunk is gone", async () => {
  const dir = await working("big");
  const big = Buffer.alloc(66 * 1024 * 1024);
  for (let i = 0; i < big.length; i += 4) big.writeUInt32LE((i * 2654435761) >>> 0, i);
  fs.writeFileSync(path.join(dir, "big.bin"), big);
  await craton(dir, "add", ".");
  await craton(dir, "commit", "-m", "big");
  const said = await craton(dir, "push");
  assert.match(said, /Chunk integrity: The commit’s Merkle root matches\. 1 file over 64 MB: all [\d,]+ chunks present .*, 16 read back now\./);
  const blob = JSON.parse(((await ctx.db.get("SELECT body FROM objects WHERE type = 'blob' AND body LIKE ?", `%"size":${big.length},%`)) as { body: string }).body) as BlobObject;
  await ctx.db.run("UPDATE chunks SET size = size + 1 WHERE hash = ?", blob.chunks[3].hash);
  const tip = (await ctx.db.get("SELECT commit_id, repo_id FROM refs WHERE kind = 'branch' ORDER BY updated_at DESC LIMIT 1")) as { commit_id: string; repo_id: number };
  const { runChecks } = await import("../src/checks/runner.ts");
  const { getRepoFor } = await import("../src/services/repos.ts");
  const me = (await ctx.db.get("SELECT id FROM owners WHERE handle = 'asha'")) as { id: number };
  const again = await runChecks(ctx, await getRepoFor(ctx, "asha", "big", me.id, "read"), tip.commit_id, "main");
  const step = again.steps.find((s) => s.name === "Chunk integrity")!;
  assert.equal(step.status, "failed");
  assert.match(step.files![0], /big\.bin: 1 of \d+ chunks are missing or the wrong size/);
});

test("a batched chunk download with an idempotency key is not kept, and a repeat gets the same bytes", async () => {
  const hashes = ((await ctx.db.all("SELECT rc.hash FROM repo_chunks rc JOIN repos r ON r.id = rc.repo_id WHERE r.name = 'edit' LIMIT 20")) as { hash: string }[]).map((r) => r.hash);
  const cache = getCache();
  const written: number[] = [];
  const set = cache.set.bind(cache);
  cache.set = ((k: string, v: string | Buffer, ttl: number) => (k.startsWith("idem:") && written.push(v.length), set(k, v, ttl))) as typeof cache.set;
  try {
    const ask = async () => {
      const r = await call("POST", "/repos/asha/edit/chunks/fetch", { hashes }, { "idempotency-key": "fetch-1" });
      assert.equal(r.status, 200);
      return Buffer.from(await r.arrayBuffer());
    };
    const first = await ask();
    assert.ok(first.length > 1024 * 1024);
    assert.ok((await ask()).equals(first));
    assert.deepEqual(written, []);
  } finally {
    cache.set = set as typeof cache.set;
  }
});

test("“not now” is not remembered: the retry with the same key goes through once the storage is back", async () => {
  const { StorageUnavailableError } = await import("../src/storage/resilient.ts");
  const data = Buffer.from("a chunk sent while the storage is away");
  const put = () => app.request(`/v1/repos/asha/edit/chunks/${sha(data)}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "idempotency-key": "put-1" }, body: data });
  const real = ctx.store.put;
  ctx.store.put = async () => {
    throw Object.assign(Object.create(StorageUnavailableError.prototype), { message: "away", retryAfterSeconds: 1 });
  };
  try {
    assert.equal((await put()).status, 503);
  } finally {
    ctx.store.put = real;
  }
  assert.equal((await put()).status, 201);
  const replay = await put();
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotency-replayed"), "true", "a result is still remembered");
});
