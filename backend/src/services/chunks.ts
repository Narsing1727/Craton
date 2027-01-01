// Chunk negotiation, upload and download: where deduplication and its privacy rule live.
//
// DECISIONS.md #3: "which of these chunks do you already have?" is answered only against chunks
// the requester may see (public, plus the repository owner's scope). Answering against every chunk
// would let anyone test whether some other customer stored a given file.

import { inGroups, insertMany } from "../db/db.ts";
import type { Ctx } from "./context.ts";
import { badRequest, notFound } from "./context.ts";
import type { RepoRow } from "./repos.ts";
import { repoScope } from "./repos.ts";
import { codecOf, compressChunk, decompressChunk, type Hint } from "../core/compress.ts";
import { decodeRefDelta, isRefDelta, refDeltaInfo } from "../core/refdelta.ts";
import { decodePieces, isPieces } from "../core/pieces.ts";
import { tileStream } from "./tiles.ts";
import { sha256Hex } from "../core/fastcdc.ts";
import type { BlobObject } from "../core/objects.ts";
import { config } from "../config.ts";

const HASH = /^[0-9a-f]{64}$/;

/** Scopes whose chunks a push to `repo` may reference without uploading them. */
export function visibleScopes(repo: Pick<RepoRow, "visibility" | "owner_id">): string[] {
  return ["public", `owner:${repo.owner_id}`, repoScope(repo)].filter((v, i, a) => a.indexOf(v) === i);
}

/** Which of `hashes` are in one of `scopes`. A few hundred hashes per statement: one query per hash was a round trip each (100,000 of them for a big push). */
async function inScopes(ctx: Ctx, hashes: string[], scopes: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const marks = scopes.map(() => "?").join(",");
  const groups = await inGroups(hashes, 500, async (group) => {
    const rows = (await ctx.db.all(`SELECT DISTINCT hash FROM chunk_scopes WHERE hash IN (${group.map(() => "?").join(",")}) AND scope IN (${marks})`, ...group, ...scopes)) as { hash: string }[];
    return rows.map((r) => r.hash);
  });
  for (const h of groups) found.add(h);
  return found;
}

/** Of `hashes`, which must the client upload before it can push to `repo`? */
export async function missingChunks(ctx: Ctx, repo: RepoRow, hashes: string[]): Promise<string[]> {
  for (const h of hashes) if (!HASH.test(h)) throw badRequest(`Invalid chunk hash: ${h}`);
  const unique = [...new Set(hashes)];
  const have = await inScopes(ctx, unique, visibleScopes(repo));
  return unique.filter((h) => !have.has(h));
}

/** Whether this repository can already reference the chunk (its own, its owner's, or public data). */
export async function visibleToRepo(ctx: Ctx, repo: RepoRow, hash: string) {
  return (await inScopes(ctx, [hash], visibleScopes(repo))).has(hash);
}

/** Store one chunk after verifying its bytes hash to its claimed id. */
export async function putChunk(ctx: Ctx, repo: RepoRow, hash: string, data: Buffer, hint?: Hint) {
  if (!HASH.test(hash)) throw badRequest("Invalid chunk hash.");
  if (data.length > config.chunking.max) throw badRequest(`Chunks are at most ${config.chunking.max} bytes.`);
  if (sha256Hex(data) !== hash) throw badRequest("Chunk bytes don’t match their hash.");
  const exists = await ctx.db.get("SELECT 1 FROM chunks WHERE hash = ?", hash);
  // Report dedup only against chunks this repository could already see: saying "someone else has
  // these bytes" would tell an uploader what's inside other people's private repositories.
  const deduplicated = await visibleToRepo(ctx, repo, hash);
  let storedSize = 0;
  if (!exists) {
    // First time anyone uploads these bytes: compress (verified lossless) and store them.
    const { stored, codec } = compressChunk(data, hash, hint);
    storedSize = stored.length;
    await ctx.store.put(hash, stored);
    await ctx.db.run("INSERT INTO chunks (hash, size, stored_size, codec) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", hash, data.length, stored.length, codec);
  }
  // The client proved it has the bytes, so it may now reference the chunk from this repository.
  await ctx.db.run("INSERT INTO chunk_scopes (hash, scope) VALUES (?, ?) ON CONFLICT DO NOTHING", hash, repoScope(repo));
  return { hash, size: data.length, deduplicated, storedSize: exists ? null : storedSize };
}

/** How many chunk puts run at once: the setting, else 8 for local disk and 24 for an object store. */
export function storeConcurrency(ctx: Ctx): number {
  return config.storeConcurrency.override || (ctx.store.kind === "local-disk" || ctx.store.kind === "memory" ? 8 : 24);
}

/**
 * Run `fn` over `items` with at most `limit` in flight, results in the order of `items`. An object store answers a put
 * in tens of milliseconds, so storing a few hundred chunks one after another is seconds of waiting that overlapping
 * them removes; the first failure stops starting new work and is thrown.
 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null) {
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i], i);
      } catch (err) {
        failed = err ?? new Error("failed");
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed !== null) throw failed;
  return out;
}

/**
 * A chunk the client already encoded (the first byte names the encoding, as in storage). The bytes are decoded within the
 * size limit and re-hashed: the server never stores something it has not seen to be exactly the chunk its hash names.
 * When the chunk is already known the encoded bytes are not used.
 */
export async function putStored(ctx: Ctx, repo: RepoRow, hash: string, stored: Buffer) {
  return (await putStoredMany(ctx, repo, [{ hash, stored }]))[0];
}

/**
 * Many encoded chunks, each checked as above. The bytes are stored a few at a time (against an object store each put is a round trip), and the
 * database is asked once and told once for all of them: a statement per chunk is a commit per chunk, which for a file of gigabytes is most of
 * the time a push takes. When one fails, those already stored are still recorded, so a retry finds them, and then the failure is thrown.
 */
export async function putStoredMany(ctx: Ctx, repo: RepoRow, items: { hash: string; stored: Buffer }[]) {
  for (const it of items) if (!HASH.test(it.hash)) throw badRequest("Invalid chunk hash.");
  const hashes = [...new Set(items.map((it) => it.hash))];
  const exists = await chunkInfos(ctx, hashes);
  // Report dedup only against what this repository could already see (see putChunk).
  const seen = await inScopes(ctx, hashes, visibleScopes(repo));
  const done = new Map<string, { size: number; storedSize: number; codec: string }>();
  let results: { hash: string; size: number; deduplicated: boolean }[] = [];
  try {
    results = await mapLimit(items, storeConcurrency(ctx), async ({ hash, stored }) => {
      const codec = codecOf(stored);
      if (!codec) throw badRequest("Unknown chunk encoding.");
      let data: Buffer;
      try {
        data = decompressChunk(stored, config.chunking.max);
      } catch {
        throw badRequest(`Chunk ${hash.slice(0, 12)} could not be decoded, or is larger than ${config.chunking.max} bytes.`);
      }
      if (sha256Hex(data) !== hash) throw badRequest("Chunk bytes don’t match their hash.");
      if (!exists.has(hash)) await ctx.store.put(hash, stored);
      if (!done.has(hash)) done.set(hash, { size: data.length, storedSize: stored.length, codec });
      return { hash, size: data.length, deduplicated: seen.has(hash) };
    });
  } finally {
    // Always in the same order, so two pushes that share chunks wait for each other instead of deadlocking.
    const rows = [...done].sort(([x], [y]) => (x < y ? -1 : 1));
    const fresh = rows.filter(([h]) => !exists.has(h));
    if (fresh.length) await insertMany(ctx.db, "chunks", ["hash", "size", "stored_size", "codec"], fresh.map(([h, c]) => [h, c.size, c.storedSize, c.codec]));
    if (rows.length) await insertMany(ctx.db, "chunk_scopes", ["hash", "scope"], rows.map(([h]) => [h, repoScope(repo)]));
  }
  return results;
}

/** Raw bytes of a chunk, if `repo` may reference it. */
export async function getChunk(ctx: Ctx, repo: RepoRow, hash: string): Promise<Buffer> {
  if (!HASH.test(hash)) throw badRequest("Invalid chunk hash.");
  const allowed = await ctx.db.get("SELECT 1 FROM repo_chunks WHERE repo_id = ? AND hash = ?", repo.id, hash);
  if (!allowed) throw notFound("Chunk");
  return readChunk(ctx, hash);
}

/** A chunk as stored (first byte = encoding), if `repo` may reference it; the client decodes and verifies it. */
export async function getStoredChunk(ctx: Ctx, repo: RepoRow, hash: string): Promise<Buffer> {
  if (!HASH.test(hash)) throw badRequest("Invalid chunk hash.");
  const allowed = await ctx.db.get("SELECT 1 FROM repo_chunks WHERE repo_id = ? AND hash = ?", repo.id, hash);
  if (!allowed) throw notFound("Chunk");
  return standalone(ctx, hash);
}

/**
 * The first of `hashes` as stored, in order, until they add up to `softBytes` (always at least one). One query says which the repository may
 * reference, and a few are read at a time, so a batch costs a handful of round trips instead of two per chunk.
 */
export async function getStoredChunks(ctx: Ctx, repo: RepoRow, hashes: string[], softBytes: number): Promise<{ hash: string; stored: Buffer }[]> {
  for (const h of hashes) if (!HASH.test(h)) throw badRequest("Invalid chunk hash.");
  const allowed = new Set((await inGroups([...new Set(hashes)], 500, (g) => ctx.db.all<{ hash: string }>(`SELECT hash FROM repo_chunks WHERE repo_id = ? AND hash IN (${g.map(() => "?").join(",")})`, repo.id, ...g))).map((r) => r.hash));
  const out: { hash: string; stored: Buffer }[] = [];
  const atOnce = storeConcurrency(ctx);
  let total = 0;
  for (let i = 0; i < hashes.length && total < softBytes; i += atOnce) {
    const group = hashes.slice(i, i + atOnce);
    if (group.some((h) => !allowed.has(h))) throw notFound("Chunk");
    for (const [k, stored] of (await mapLimit(group, atOnce, (h) => standalone(ctx, h))).entries()) {
      out.push({ hash: group[k], stored });
      total += stored.length;
    }
  }
  return out;
}

/** A stored chunk in an encoding that can be decoded by itself. */
async function standalone(ctx: Ctx, hash: string): Promise<Buffer> {
  const stored = await ctx.store.get(hash);
  if (!stored) throw notFound("Chunk bytes");
  // A chunk kept as a difference, or as the pieces of compressed tiles, is only readable next to what it is made from, which a
  // client does not have: send it in an encoding that stands alone.
  if (isRefDelta(stored)) {
    const data = await decodeStored(ctx, hash, stored);
    const info = refDeltaInfo(stored);
    return compressChunk(data, hash, info.records ? { kind: "records", width: info.width } : { kind: "numeric", width: info.width as 2 | 4 | 8 }).stored;
  }
  if (isPieces(stored)) return compressChunk(await decodeAny(ctx, hash, stored), hash, { kind: "incompressible" }).stored;
  return stored;
}

/** The chunk a stored difference stands for: the chunks it names are read (they are always whole chunks), then the difference is applied. */
async function decodeStored(ctx: Ctx, hash: string, stored: Buffer): Promise<Buffer> {
  const info = refDeltaInfo(stored);
  const parts: Buffer[] = [];
  for (const r of info.refs) {
    const base = await ctx.store.get(r.hash);
    if (!base) throw notFound(`Chunk bytes (a base of ${hash.slice(0, 12)})`);
    if (isRefDelta(base) || isPieces(base)) throw new Error(`Stored chunk ${hash} is built on ${r.hash}, which is itself stored in pieces`);
    const whole = decompressChunk(base);
    if (sha256Hex(whole) !== r.hash) throw new Error(`Stored chunk ${r.hash} is corrupt`);
    parts.push(whole.subarray(r.from, r.to));
  }
  return decodeRefDelta(stored, Buffer.concat(parts));
}

export async function readChunk(ctx: Ctx, hash: string): Promise<Buffer> {
  const stored = await ctx.store.get(hash);
  if (!stored) throw notFound("Chunk bytes");
  const data = await decodeAny(ctx, hash, stored);
  if (sha256Hex(data) !== hash) throw new Error(`Stored chunk ${hash} is corrupt`);
  return data;
}

/**
 * The chunks of a file in order, the next few already being read while one is sent: read one at a time, a file of gigabytes takes a round trip
 * to the store for every 128 KB or so. Memory is those few chunks, whatever the file's size.
 */
export async function* readChunksAhead(ctx: Ctx, list: BlobObject["chunks"], ahead = storeConcurrency(ctx)): AsyncGenerator<Buffer, undefined> {
  const reading: Promise<Buffer>[] = [];
  let next = 0;
  for (;;) {
    while (reading.length < ahead && next < list.length) {
      const chunk = readChunk(ctx, list[next++].hash);
      chunk.catch(() => {}); // a failure is thrown when its turn comes, not as an unhandled rejection before
      reading.push(chunk);
    }
    if (!reading.length) return undefined;
    yield await reading.shift()!;
  }
}

/** The chunk's bytes from whatever form it is stored in. */
export async function decodeAny(ctx: Ctx, hash: string, stored: Buffer): Promise<Buffer> {
  if (isRefDelta(stored)) return decodeStored(ctx, hash, stored);
  if (isPieces(stored)) return decodePieces(stored, (key) => tileStream(ctx, key));
  return decompressChunk(stored);
}

/** Re-export for the repack service: decode a stored difference. */
export { decodeStored };

/** Random access into a stored file without reassembling all of it (used by the checks runner). */
export type ChunkInfo = { size: number; stored_size: number; codec: string };

/** Size, stored size and codec of many chunks, a thousand to a query (a large file has tens of thousands of chunks). */
export async function chunkInfos(ctx: Ctx, hashes: Iterable<string>): Promise<Map<string, ChunkInfo>> {
  const wanted = [...new Set(hashes)];
  const rows = await inGroups(wanted, 1000, (g) => ctx.db.all<ChunkInfo & { hash: string }>(`SELECT hash, size, stored_size, codec FROM chunks WHERE hash IN (${g.map(() => "?").join(",")})`, ...g));
  return new Map(rows.map((r) => [r.hash, r]));
}

/** What one reader keeps of a file it is reading: enough for a header, its directories and the tiles around a view, whatever the file's size. */
const READER_CACHE_BYTES = 16 * 1024 * 1024;

/** The chunk that holds the byte at `offset`, by binary search over where each chunk starts. */
export function chunkIndexAt(starts: number[], offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Reads any part of a stored file. The chunks used last stay in memory up to a fixed size: the map viewer keeps readers open, and a file can be many GB. */
export class BlobReader {
  private readonly ctx: Ctx;
  private readonly blob: BlobObject;
  private readonly starts: number[];
  private readonly cache = new Map<number, Buffer>();
  private cachedBytes = 0;

  constructor(ctx: Ctx, blob: BlobObject) {
    this.ctx = ctx;
    this.blob = blob;
    this.starts = [];
    let offset = 0;
    for (const c of blob.chunks) {
      this.starts.push(offset);
      offset += c.size;
    }
  }

  get size() {
    return this.blob.size;
  }

  private async chunkAt(i: number) {
    const hit = this.cache.get(i);
    if (hit) {
      // Used again: move it to the end, so the first entry is always the one unused the longest.
      this.cache.delete(i);
      this.cache.set(i, hit);
      return hit;
    }
    const buf = await readChunk(this.ctx, this.blob.chunks[i].hash);
    if (!this.cache.has(i)) {
      this.cache.set(i, buf);
      this.cachedBytes += buf.length;
      for (const [k, old] of this.cache) {
        if (this.cachedBytes <= READER_CACHE_BYTES || k === i) break;
        this.cache.delete(k);
        this.cachedBytes -= old.length;
      }
    }
    return buf;
  }

  async read(offset: number, length: number): Promise<Buffer> {
    const end = Math.min(offset + length, this.blob.size);
    if (offset >= end) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    for (let i = chunkIndexAt(this.starts, offset); i < this.blob.chunks.length && this.starts[i] < end; i++) {
      const buf = await this.chunkAt(i);
      const from = Math.max(offset, this.starts[i]) - this.starts[i];
      const to = Math.min(end, this.starts[i] + buf.length) - this.starts[i];
      parts.push(buf.subarray(from, to));
    }
    return Buffer.concat(parts);
  }

  async readAll(): Promise<Buffer> {
    return this.read(0, this.blob.size);
  }
}

const WINDOW_CHUNKS = 6;

/** Reads a stored file in pieces, keeping only the last few chunks in memory (BlobReader keeps every chunk it has read). */
export class ChunkWindow {
  private readonly cache = new Map<number, Buffer>();
  private readonly starts: number[] = [];
  private readonly ctx: Ctx;
  private readonly blob: BlobObject;
  constructor(ctx: Ctx, blob: BlobObject) {
    this.ctx = ctx;
    this.blob = blob;
    let at = 0;
    for (const c of blob.chunks) (this.starts.push(at), (at += c.size));
  }
  private async chunk(i: number) {
    let b = this.cache.get(i);
    if (!b) {
      b = await readChunk(this.ctx, this.blob.chunks[i].hash);
      this.cache.set(i, b);
      if (this.cache.size > WINDOW_CHUNKS) this.cache.delete(this.cache.keys().next().value!);
    }
    return b;
  }
  async read(offset: number, length: number): Promise<Buffer> {
    const end = Math.min(offset + length, this.blob.size);
    if (offset >= end) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    for (let i = chunkIndexAt(this.starts, offset); i < this.blob.chunks.length && this.starts[i] < end; i++) {
      const b = await this.chunk(i);
      parts.push(b.subarray(Math.max(offset, this.starts[i]) - this.starts[i], Math.min(end, this.starts[i] + b.length) - this.starts[i]));
    }
    return Buffer.concat(parts);
  }
}

