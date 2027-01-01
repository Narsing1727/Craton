// Runtime configuration. Every value can be overridden with an environment variable.
// The three product decisions from ../DECISIONS.md live here as single settings.

import path from "node:path";
import fs from "node:fs";

const root = path.resolve(import.meta.dirname, "..");

// A settings file, so an operator does not have to set environment variables by hand: backend/.env (or the file
// CRATON_ENV_FILE names). Real environment variables win over it. Tests never read the default file, so a developer's
// own credentials cannot change their results.
{
  const named = process.env.CRATON_ENV_FILE;
  const file = named ?? (process.env.NODE_TEST_CONTEXT ? "" : path.join(root, ".env"));
  if (file && fs.existsSync(file)) {
    try {
      process.loadEnvFile(file);
    } catch (err) {
      console.error(`Could not read ${file}: ${(err as Error).message}`);
    }
  }
}
const env = process.env;

/** This package's own version, so the server and the CLI can say which build they are. */
function readVersion(): string {
  try {
    return (JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const config = {
  /** The build's version, the API's compatibility number, and the oldest CLI that is expected to work against it. */
  version: readVersion(),
  apiVersion: 1,
  minCliVersion: "0.1.0",
  port: Number(env.PORT ?? 4000),
  /**
   * One JSON line per API request on standard output when CRATON_ACCESS_LOG=1: time, method, route pattern, status,
   * milliseconds, request id, who. Never bodies, query strings or tokens. `write` is replaceable so tests can listen.
   */
  accessLog: { enabled: env.CRATON_ACCESS_LOG === "1", write: (line: string) => void process.stdout.write(line + String.fromCharCode(10)) } as { enabled: boolean; write: (line: string) => void },
  /** Where the SQLite database and local chunk store live. */
  dataDir: path.resolve(env.CRATON_DATA_DIR ?? path.join(root, "data")),

  /**
   * The database: PostgreSQL. CRATON_DATABASE_URL (or DATABASE_URL) is a connection string such as
   * postgres://user:password@host:5432/craton?sslmode=require (AWS RDS or Aurora included). Without one, a development checkout
   * runs Postgres inside this process (PGlite) and keeps it in <data dir>/pgdata. `caFile` is a certificate bundle to verify an RDS
   * server against (the AWS global bundle); `poolMax` is how many connections the server may hold.
   */
  database: {
    url: env.CRATON_DATABASE_URL ?? env.DATABASE_URL ?? "",
    caFile: env.CRATON_DB_CA ?? "",
    poolMax: Math.max(1, Math.min(200, Math.floor(Number(env.CRATON_DB_POOL_MAX ?? 20)) || 20)),
    /** A statement that runs longer than this is cancelled by the server (0 turns it off). Stops one runaway query holding a connection. */
    statementTimeoutMs: Math.max(0, Math.floor(Number(env.CRATON_DB_STATEMENT_TIMEOUT_MS ?? 120_000)) || 0),
  },
  /** The address identity providers reach this API at (for the SCIM base URL shown in settings). */
  publicApiUrl: (env.CRATON_PUBLIC_API_URL ?? `http://localhost:${Number(env.PORT ?? 4000)}`).replace(/\/+$/, ""),
  /**
   * Requests this server works on at once before it turns new ones away with 503 and Retry-After (0 turns it off). A server that takes on
   * more than it can finish gets slower for everyone and then falls over; refusing early keeps the ones it has moving and lets a load
   * balancer or a client's retry find a server with room. Health, readiness and metrics are never refused.
   */
  maxInFlight: Math.max(0, Math.floor(Number(env.CRATON_MAX_IN_FLIGHT ?? 400)) || 0),
  /** How many of the most starred repositories the server gets ready for at start-up (0 turns it off): see services/warmup.ts. */
  warmup: Math.max(0, Math.floor(Number(env.CRATON_WARMUP_REPOS ?? 12)) || 0),
  /** Serving /metrics (Prometheus text format) needs this token as a Bearer token; empty leaves the endpoint off. */
  metrics: { token: env.CRATON_METRICS_TOKEN ?? "" },
  /** How many seconds an anonymous visitor's copy of the explore list and trending may be reused (0 turns it off). */
  pageCacheSeconds: Math.max(0, Number(env.CRATON_PAGE_CACHE_SECONDS ?? 10) || 0),
  /** Where the web app lives, for links the API writes (password reset). */
  webUrl: (env.CRATON_WEB_URL ?? "http://localhost:3100").replace(/\/+$/, ""),
  /** Origins allowed to call the API from a browser. */
  /** Socket addresses allowed to pass on the browser's address (x-craton-client-ip): the web app. */
  trustedProxies: (env.CRATON_TRUSTED_PROXIES ?? "127.0.0.1,::1,::ffff:127.0.0.1").split(",").map((s) => s.trim()),
  corsOrigins: (env.CRATON_CORS_ORIGINS ?? "http://localhost:3100").split(","),

  /** Render map previews in the background after a push. CRATON_PREWARM_PREVIEWS=off to disable. */
  prewarmPreviews: env.CRATON_PREWARM_PREVIEWS !== "off",

  /**
   * Webhooks call URLs that users typed, so private and loopback addresses are refused. Set
   * CRATON_WEBHOOKS_ALLOW_PRIVATE=1 only on a development machine (and in tests) to reach localhost.
   * autoDeliver: send as soon as an event happens; the tests turn it off to deliver on demand.
   */
  webhooks: { allowPrivate: env.CRATON_WEBHOOKS_ALLOW_PRIVATE === "1", autoDeliver: true } as { allowPrivate: boolean; autoDeliver: boolean },

  /** Files added from the browser (bigger ones go through the CLI, which resumes and verifies every chunk). */
  upload: { maxBytes: Number(env.CRATON_UPLOAD_MAX_MB ?? 100) * 1024 * 1024, maxFiles: 200 },

  /** Refuse a push or upload that contains a credential (CRATON_SECRET_SCAN=off turns it off for the whole server). */
  secretScan: { enabled: (env.CRATON_SECRET_SCAN ?? "on").toLowerCase() !== "off" } as { enabled: boolean },

  /**
   * Chunks stored at once during a push or an upload. Unset (0) means automatic: 8 on the local disk, where file
   * creation is the limit, and 24 against an object store, where each put is a round trip and waiting is the cost.
   */
  storeConcurrency: { override: Math.min(64, Math.max(0, Math.floor(Number(env.CRATON_STORE_CONCURRENCY ?? 0)) || 0)) } as { override: number },

  /**
   * Passkeys (WebAuthn) belong to a site name, the relying party id, and are only accepted from the pages of that site.
   * By default both come from CRATON_WEB_URL (host name and origin), which is right for one site. Set the id to a parent
   * domain (nerolith.in) to share passkeys across its subdomains, and list every web origin that may use them.
   */
  passkey: {
    rpId: env.CRATON_PASSKEY_RP_ID ?? "",
    origins: (env.CRATON_PASSKEY_ORIGINS ?? "").split(",").map((v) => v.trim()).filter(Boolean),
  } as { rpId: string; origins: string[] },

  /**
   * "Continue with Google" (OpenID Connect, authorization code with PKCE). The button appears only when both the
   * client id and the secret are set. The URLs and issuers are Google's; they are settings only so a test can run a
   * local stand-in for Google.
   */
  google: {
    clientId: env.CRATON_GOOGLE_CLIENT_ID ?? "",
    clientSecret: env.CRATON_GOOGLE_CLIENT_SECRET ?? "",
    authUrl: env.CRATON_GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: env.CRATON_GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token",
    jwksUrl: env.CRATON_GOOGLE_JWKS_URL ?? "https://www.googleapis.com/oauth2/v3/certs",
    issuers: (env.CRATON_GOOGLE_ISSUER ?? "https://accounts.google.com,accounts.google.com").split(",").map((v) => v.trim()),
  } as { clientId: string; clientSecret: string; authUrl: string; tokenUrl: string; jwksUrl: string; issuers: string[] },

  /**
   * "Continue with GitHub" (OAuth 2.0 with PKCE; the account and its verified email are read from GitHub's API). The
   * button appears only when both the client id and the secret are set. The URLs are GitHub's; settings only so a test
   * can run a local stand-in.
   */
  github: {
    clientId: env.CRATON_GITHUB_CLIENT_ID ?? "",
    clientSecret: env.CRATON_GITHUB_CLIENT_SECRET ?? "",
    authUrl: env.CRATON_GITHUB_AUTH_URL ?? "https://github.com/login/oauth/authorize",
    tokenUrl: env.CRATON_GITHUB_TOKEN_URL ?? "https://github.com/login/oauth/access_token",
    apiUrl: (env.CRATON_GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
  } as { clientId: string; clientSecret: string; authUrl: string; tokenUrl: string; apiUrl: string },

  /**
   * Storing a changed chunk of a numeric raster as its difference from the previous version (a datum shift or a smooth
   * recalibration becomes a few percent of its size). On unless CRATON_REPACK=0; the stored bytes are verified to decode to
   * the exact chunk first. Tests leave it off unless CRATON_REPACK=1.
   */
  repack: { auto: env.CRATON_REPACK === "1" || (env.CRATON_REPACK !== "0" && !process.env.NODE_TEST_CONTEXT) } as { auto: boolean },

  /**
   * The cold tier: DEFLATE GeoTIFFs that are no longer the latest version are kept as their pixels (about 28% smaller, and a
   * changed tile as its difference from an earlier one), and the original bytes are made again when they are read. Off unless
   * CRATON_RECODE=1: reading an old version then costs CPU (tiles are compressed again), which is a choice for the operator.
   * `cacheBytes` is how much recompressed tile data is kept in memory for the reads that follow.
   */
  recode: {
    auto: env.CRATON_RECODE === "1",
    cacheBytes: Math.max(16, Math.min(4096, Math.floor(Number(env.CRATON_TILE_CACHE_MB ?? 128)) || 128)) * 1024 * 1024,
  } as { auto: boolean; cacheBytes: number },

  /** Content-defined chunking sizes (bytes). Average 128 KB, like the UI promises. */
  chunking: { min: 32 * 1024, avg: 128 * 1024, max: 512 * 1024 },

  /** DECISIONS.md #3: cross-account dedup covers public data only. */
  dedupScope: "public-plus-owner" as const,

  /** DECISIONS.md #2: store byte-identical originals; no format conversion on ingest. */
  normalizeOnIngest: false,

  /** With chunks on the local disk: refuse new ones when less than this is free, so a full disk never stops the database next to them. 0 = off. */
  minFreeDiskBytes: Math.max(0, Number(env.CRATON_MIN_FREE_DISK_GB ?? 0) || 0) * 1024 ** 3,

  /** DECISIONS.md #1: plan limits, bytes stored after deduplication (design doc numbers). */
  plans: {
    free: { storageBytes: Math.round((Number(env.CRATON_FREE_STORAGE_GB ?? 20) > 0 ? Number(env.CRATON_FREE_STORAGE_GB ?? 20) : 20) * 1024 ** 3), privateRepos: 3 },
    team: { storageBytes: 200 * 1024 ** 3, privateRepos: Infinity },
  },

  /**
   * Transactional email. With EMAIL_API_KEY set, mail goes through Resend or Postmark; otherwise
   * it's written to data/outbox/ (and logged) so every flow still works in development.
   */
  email: {
    provider: (env.EMAIL_PROVIDER ?? "resend") as "resend" | "postmark",
    apiKey: env.EMAIL_API_KEY ?? "",
    from: env.EMAIL_FROM ?? "Craton <no-reply@craton.local>",
  },

  /** A file lock older than this many days is reported as stale, so the holder and the admins are nudged to let go. */
  locks: { staleAfterDays: Number(env.CRATON_LOCK_STALE_DAYS ?? 7) },

  /** Request limits (per client IP or token, per window). Set CRATON_RATE_LIMITS=off to disable. */
  limits: {
    enabled: env.CRATON_RATE_LIMITS !== "off",
    api: { max: Number(env.CRATON_API_RATE ?? 1200), windowMs: 60_000 },
    login: { max: 10, windowMs: 15 * 60_000 },
    signup: { max: Math.max(1, Math.floor(Number(env.CRATON_SIGNUPS_PER_HOUR ?? 10)) || 10), windowMs: 60 * 60_000 },
    reset: { max: 5, windowMs: 60 * 60_000 },
    /** Failed sign-ins on one account before it's locked for the window. */
    lockout: { max: 10, windowMs: 15 * 60_000 },
  },

  /** Cloudflare R2 (S3 API). When all four are set, chunks are stored in R2 instead of on disk. */
  r2: {
    accountId: env.R2_ACCOUNT_ID ?? "",
    accessKeyId: env.R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? "",
    bucket: env.R2_BUCKET ?? "",
  },

  /**
   * Amazon S3 (or an S3-compatible service with its own endpoint). When the bucket and region are set, chunks are stored there instead
   * of on disk. Without access keys the process uses the role of the ECS task or EC2 instance it runs on.
   */
  /**
   * Copies of the database the server makes by itself (see services/backup.ts). On by default, every 24 hours, when there is no database server
   * address (the data folder is then the only copy of everything); off when a database server is used, which has its own snapshots.
   */
  backup: {
    everyHours: Math.max(0, Number(env.CRATON_BACKUP_EVERY_HOURS ?? (env.CRATON_DATABASE_URL || env.DATABASE_URL ? 0 : 24)) || 0),
    dir: env.CRATON_BACKUP_DIR ? path.resolve(env.CRATON_BACKUP_DIR) : path.join(path.resolve(env.CRATON_DATA_DIR ?? path.join(root, "data")), "backups"),
    keep: Math.min(365, Math.max(1, Math.floor(Number(env.CRATON_BACKUP_KEEP ?? 14)) || 14)),
  },

  /** How long (ms) a server remembers which token a request carries, instead of looking it up again (0 turns it off); see services/accounts.ts. */
  authCacheMs: Math.min(60_000, Math.max(0, Math.floor(Number(env.CRATON_AUTH_CACHE_MS ?? 2000)) || 0)),

  /** Seconds a stopping server keeps answering (readiness 503, Connection: close) before it stops taking connections; see api/lifecycle.ts. */
  drainSeconds: Math.min(120, Math.max(0, Number(env.CRATON_DRAIN_SECONDS ?? (env.NODE_ENV === "production" ? 10 : 0)) || 0)),

  /** How an object store (S3, R2) is called: tries per request and the time one try may take, see storage/resilient.ts. */
  objectStore: {
    attempts: Math.min(10, Math.max(1, Math.floor(Number(env.CRATON_STORE_ATTEMPTS ?? 5)) || 5)),
    timeoutMs: Math.min(300, Math.max(2, Math.floor(Number(env.CRATON_STORE_TIMEOUT_SECONDS ?? 30)) || 30)) * 1000,
  },

  s3: {
    bucket: env.CRATON_S3_BUCKET ?? "",
    region: env.CRATON_S3_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "",
    endpoint: env.CRATON_S3_ENDPOINT ?? "",
    prefix: env.CRATON_S3_PREFIX ?? "",
    accessKeyId: env.CRATON_S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID ?? "",
    secretAccessKey: env.CRATON_S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY ?? "",
    sessionToken: env.AWS_SESSION_TOKEN ?? "",
  },
} as const;

export const r2Enabled = () => Boolean(config.r2.accountId && config.r2.accessKeyId && config.r2.secretAccessKey && config.r2.bucket);
export const s3Enabled = () => Boolean(config.s3.bucket && config.s3.region);
/** Chunks live in an object store (R2 or S3) rather than on this machine's disk. */
export const objectStoreEnabled = () => r2Enabled() || s3Enabled();
