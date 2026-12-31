import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeText } from "../db/dedupe";
import { escapeLike, openHomeStore, openStore } from "../db/store";
import { NotFoundError, TierkeepError } from "./errors";
import {
  DEFAULT_GLOBAL_CONFIG,
  globalConfigPath,
  writeGlobalConfig,
} from "./globalConfig";
import { probeWritable, resolveHome } from "./home";
import { canonicalPath } from "./platform";
import { TIERS, type Tier } from "./remember";
import { collectRoots, type RootRef, scopedWriteTarget } from "./root";
import { openRootStore, storeFileFor } from "./storeRef";
import { trashRawSource } from "./trash";

/**
 * The ingest write path (migration 007): one raw file -> one `raw_sources`
 * row in exactly one store. Raw sources are NOT memories — the six memory
 * kinds are unchanged and nothing here writes `memories` or `memory_history`.
 *
 * Security (all mandatory, from the red-team):
 *  (a) the allowed roots and the opened file descriptor are realpath'd; the
 *      file actually read must sit under an allowed root, and only that
 *      realpath is stored, never the user-supplied path;
 *  (b) the escape zero-case: a symlink pointing outside resolves through
 *      realpathSync to its real target and fails the containment check;
 *  (c) a sensitive-basename deny-list is checked on the real path — extended
 *      to id_ names, the .pem/.key/.old/.bak suffixes, .netrc/.envrc/.npmrc/
 *      .pypirc, .kube/.docker/.config/gh segments, the store basenames
 *      tierkeep.sqlite/trash.sqlite/home.sqlite and their SQLite sidecars,
 *      any .tierkeep segment,
 *      plus the ~/wiki lock (mirroring export's assertSafeOutDir — the vault
 *      and trash/history never land in the MCP-served raw_sources);
 *  (c2) a real target with nlink > 1 (hard link) is refused — an innocuous
 *      second name must not bypass the deny-list;
 *  (d) sha256 over the full content, size_bytes, excerpt = first 4096 bytes
 *      decoded as UTF-8 (lossy on a bad boundary is fine);
 *  (e) same realpath + sha256 already ingested -> the existing row comes
 *      back with duplicate: true;
 *  (f) origin is recorded as 'cli'.
 */

/** Excerpt cap: first 4096 bytes of the file. */
export const EXCERPT_BYTES = 4096;

export interface RawSourceRow {
  id: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  excerpt: string;
  ingestedAt: string;
  origin: string;
  provenance: string;
}

/** One `raw_sources` row exactly as SQLite returns it. */
interface RawSourceDbRow {
  id: string;
  path: string;
  sha256: string;
  size_bytes: number;
  excerpt: string;
  excerpt_norm: string;
  ingested_at: string;
  origin: string;
  provenance: string;
}

function toRawSourceRow(r: RawSourceDbRow): RawSourceRow {
  return {
    id: r.id,
    path: r.path,
    sha256: r.sha256,
    sizeBytes: r.size_bytes,
    excerpt: r.excerpt,
    ingestedAt: r.ingested_at,
    origin: r.origin,
    provenance: r.provenance,
  };
}

/** Sensitive basenames rejected at ingest, matched case-insensitively. */
const DENY_BASENAMES = new Set([
  ".env",
  ".netrc",
  ".envrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".git",
  "install.json",
  "update-check.json",
]);
/**
 * The tool's own store/trash files: trash and history content must never land
 * in `raw_sources` (it IS served over MCP search — agents never see
 * trash/history). A `.tierkeep` segment catches the repo stores; these exact
 * basenames and SQLite sidecars catch them anywhere else (home.sqlite sits
 * directly in the home).
 */
const DENY_STORE_BASENAMES = new Set([
  "tierkeep.sqlite",
  "trash.sqlite",
  "home.sqlite",
]);
/** Directory names whose contents are rejected wherever they appear. */
const DENY_DIR_SEGMENTS = new Set([
  ".ssh",
  ".git",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
]);

/** The deny-list verdict for a real path, or null when it is allowed. */
function denyVerdict(realPath: string): string | null {
  const base = path.basename(realPath).toLowerCase();
  if (DENY_BASENAMES.has(base)) return base;
  if (base.startsWith(".env.")) return base;
  if (base.startsWith(".envrc.")) return base;
  // id_rsa, id_dsa, id_ecdsa, id_ed25519, id_ed25519.old, ... — any id_* name.
  if (base.startsWith("id_")) return base;
  if (
    base.endsWith(".pem") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base.endsWith(".key") ||
    base.endsWith(".old") ||
    base.endsWith(".bak")
  ) {
    return base;
  }
  if (base.includes("credentials")) return base;
  const storeBase = base.replace(/-(wal|shm|journal)$/, "");
  if (DENY_STORE_BASENAMES.has(storeBase)) return base;
  const segs = realPath.split(path.sep);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i].toLowerCase();
    if (seg === ".tierkeep") return segs[i];
    if (DENY_DIR_SEGMENTS.has(seg)) return segs[i];
    if (seg === ".config" && (segs[i + 1] ?? "").toLowerCase() === "gh") {
      return ".config/gh";
    }
  }
  // The vault lock (mirroring assertSafeOutDir in
  // cli/commands/export.ts): ~/wiki — realpath'd on both sides — is never
  // ingested, so vault content cannot land in the MCP-served raw sources.
  const realHome = canonicalPath(os.homedir());
  const wiki = path.join(realHome, "wiki");
  const realWiki = existsSync(wiki) ? canonicalPath(wiki) : wiki;
  if (inside(realWiki.toLowerCase(), realPath.toLowerCase())) {
    return "~/wiki";
  }
  return null;
}

/** realpath(target) must sit under one of the realpath'd allowed roots. */
function assertInsideAllowed(realTarget: string, allowedRoots: string[]): void {
  for (const root of allowedRoots) {
    if (inside(root, realTarget)) return;
  }
  throw new TierkeepError(
    `refusing to ingest ${realTarget}: outside the allowed roots (${allowedRoots.join(", ")}) — paths and symlinks escaping the scope root or TIERKEEP_HOME are rejected`,
  );
}

function assertAllowedTarget(realTarget: string, allowedRoots: string[]): void {
  assertInsideAllowed(realTarget, allowedRoots);
  const denied = denyVerdict(realTarget);
  if (denied) {
    throw new TierkeepError(
      `refusing to ingest ${realTarget}: sensitive name '${denied}' is on the deny-list`,
    );
  }
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}

interface VerifiedSource {
  realTarget: string;
  sha256: string;
  sizeBytes: number;
  excerpt: string;
}

/** Windows has no /dev/fd. Re-resolve the path and match its device and
 * file ID against the open handle. Never fall back to an unchecked path. */
function verifiedPath(
  fd: number,
  openedPath: string,
  allowedRoots: string[],
): { realTarget: string; opened: BigIntStats } {
  const opened = fstatSync(fd, { bigint: true });
  if (!opened.isFile()) throw new TierkeepError("not a regular file");
  if (opened.nlink !== 1n)
    throw new TierkeepError(
      "refusing to ingest a shared or removed file (nlink must be 1)",
    );
  let realTarget: string;
  try {
    if (process.platform === "win32") {
      realTarget = canonicalPath(openedPath);
      const current = statSync(realTarget, { bigint: true });
      if (
        opened.ino === 0n ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino
      ) {
        throw new Error("file changed");
      }
    } else {
      const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
      realTarget = realpathSync(path.join(fdDir, String(fd)));
    }
  } catch {
    throw new TierkeepError("cannot verify the opened file's path");
  }
  assertAllowedTarget(realTarget, allowedRoots);
  return { realTarget, opened };
}

/** Only the first 4 KiB are stored. Hash large files in bounded chunks. */
export function readVerifiedSource(
  fd: number,
  allowedRoots: string[],
  openedPath: string,
): VerifiedSource {
  const { realTarget, opened } = verifiedPath(fd, openedPath, allowedRoots);
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const prefix = Buffer.allocUnsafe(EXCERPT_BYTES);
  let sizeBytes = 0;
  for (;;) {
    const n = readSync(fd, buffer, 0, buffer.length, null);
    if (!n) break;
    hash.update(buffer.subarray(0, n));
    if (sizeBytes < EXCERPT_BYTES)
      buffer.copy(prefix, sizeBytes, 0, Math.min(n, EXCERPT_BYTES - sizeBytes));
    sizeBytes += n;
  }
  const after = verifiedPath(fd, openedPath, allowedRoots);
  if (after.realTarget !== realTarget)
    throw new TierkeepError("source moved during ingest");
  if (
    opened.size !== after.opened.size ||
    opened.mtimeNs !== after.opened.mtimeNs ||
    opened.ctimeNs !== after.opened.ctimeNs ||
    BigInt(sizeBytes) !== opened.size
  )
    throw new TierkeepError("source changed during ingest");
  return {
    realTarget,
    sizeBytes,
    sha256: hash.digest("hex"),
    excerpt: prefix
      .subarray(0, Math.min(sizeBytes, EXCERPT_BYTES))
      .toString("utf8"),
  };
}

export interface IngestOptions {
  /** Directory scope resolution starts from (CLI/MCP process cwd). */
  cwd: string;
  /** The user-supplied path; only its realpath is ever stored. */
  userPath: string;
  /** Requested scope. Null = CLI default repo. */
  scope: Tier | null;
  /** Explicit initialized root (CLI --root); nearest root discovery otherwise. */
  root?: string;
  provenance?: Record<string, unknown>;
}

export interface IngestResult extends RawSourceRow {
  duplicate: boolean;
  tier: Tier;
  storeDir: string;
  downgraded: boolean;
}

/**
 * Ingest one file into the store its scope resolves to — the same scope policy
 * as `remember`: repo default, tree writes to the nearest initialized
 * ancestor and falls back to repo (reported as downgraded), user requires a
 * resolvable writable home and fails loud otherwise.
 */
export function ingestFile(opts: IngestOptions): IngestResult {
  if (opts.scope !== null && !TIERS.includes(opts.scope)) {
    throw new TierkeepError(
      `invalid scope '${opts.scope}' — scopes: ${TIERS.join(" | ")}`,
      2,
    );
  }
  const home = resolveHome();
  let db: Database;
  let tier: Tier;
  let storeDir: string;
  let downgraded = false;
  if (opts.scope === "user") {
    if (!home) {
      throw new TierkeepError(
        "user scope unavailable: dev runtime without TIERKEEP_HOME — set TIERKEEP_HOME",
      );
    }
    if (!probeWritable(home)) {
      throw new TierkeepError(`user scope home is not writable: ${home}`);
    }
    if (!existsSync(globalConfigPath(home))) {
      writeGlobalConfig(home, DEFAULT_GLOBAL_CONFIG);
    }
    db = openHomeStore(home, { create: true });
    tier = "user";
    storeDir = home;
  } else {
    const target = scopedWriteTarget(opts.cwd, opts.scope ?? "repo", opts.root);
    db = openStore(target.dir);
    tier = target.tier;
    storeDir = target.dir;
    downgraded = target.downgraded;
  }
  try {
    // (a) allowed roots, realpath'd: the resolved scope root and TIERKEEP_HOME.
    const allowedRoots = [canonicalPath(storeDir)];
    if (home && existsSync(home)) {
      const realHome = canonicalPath(home);
      if (!allowedRoots.includes(realHome)) allowedRoots.push(realHome);
    }
    // (a)+(b): realpath the target — a symlink pointing outside resolves to
    // its real target here and fails the containment check below.
    let realTarget: string;
    try {
      realTarget = canonicalPath(path.resolve(opts.cwd, opts.userPath));
    } catch {
      throw new TierkeepError(`no such file: ${opts.userPath}`);
    }
    assertAllowedTarget(realTarget, allowedRoots);
    if (!statSync(realTarget).isFile())
      throw new TierkeepError("not a regular file");
    // Open once, then verify the descriptor's actual path and read that inode.
    const fd = openSync(
      realTarget,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let verified: VerifiedSource;
    try {
      verified = readVerifiedSource(fd, allowedRoots, realTarget);
    } finally {
      closeSync(fd);
    }
    const { sha256, sizeBytes, excerpt } = verified;
    realTarget = verified.realTarget;
    // (e) idempotent-ish: same realpath + sha256 already present.
    const existing = db
      .query("SELECT * FROM raw_sources WHERE path = ? AND sha256 = ?")
      .get(realTarget, sha256) as RawSourceDbRow | null;
    if (existing) {
      return {
        ...toRawSourceRow(existing),
        duplicate: true,
        tier,
        storeDir,
        downgraded,
      };
    }
    const id = randomUUID();
    const ingestedAt = new Date().toISOString();
    const provenance = JSON.stringify(opts.provenance ?? {});
    db.query(
      `INSERT INTO raw_sources
         (id, path, sha256, size_bytes, excerpt, excerpt_norm, ingested_at, origin, provenance)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      realTarget,
      sha256,
      sizeBytes,
      excerpt,
      // The indexed copy, folded exactly like the query tokenizer (003 pattern).
      normalizeText(excerpt),
      ingestedAt,
      "cli", // (f)
      provenance,
    );
    return {
      id,
      path: realTarget,
      sha256,
      sizeBytes,
      excerpt,
      ingestedAt,
      origin: "cli",
      provenance,
      duplicate: false,
      tier,
      storeDir,
      downgraded,
    };
  } finally {
    db.close();
  }
}

/** Where the raw source lives: the holding store's cascade ref + file, and the row. */
export interface FoundRawSource {
  ref: RootRef;
  storeFile: string;
  row: RawSourceRow;
}

/**
 * Read-cascade lookup for raw sources, mirroring findMemory: each store in
 * range in walk order, prefix accepted (>= 4 chars, startsWith decides). A
 * store still at a pre-007 schema has no raw_sources table and is skipped.
 */
export function findRawSource(
  cwd: string,
  idOrPrefix: string,
  opts: { noHome?: boolean } = {},
): FoundRawSource {
  const searched: string[] = [];
  const prefixHits: FoundRawSource[] = [];
  for (const ref of collectRoots(cwd, opts)) {
    const storeFile = storeFileFor(ref);
    if (ref.tier === "user" && !existsSync(storeFile)) {
      console.error(
        `warn: home store not found, skipping user tier: ${storeFile}`,
      );
      continue;
    }
    const db = openRootStore(ref, { readonly: true });
    try {
      const hasTable = db
        .query(
          "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'raw_sources'",
        )
        .get() as { one: number } | null;
      searched.push(`${ref.tier} ${storeFile}`);
      if (!hasTable) continue;
      const exact = db
        .query("SELECT * FROM raw_sources WHERE id = ?")
        .get(idOrPrefix) as RawSourceDbRow | null;
      if (exact) return { ref, storeFile, row: toRawSourceRow(exact) };
      if (idOrPrefix.length >= 4) {
        const candidates = (
          db
            .query("SELECT * FROM raw_sources WHERE id LIKE ? ESCAPE '\\'")
            .all(`${escapeLike(idOrPrefix)}%`) as RawSourceDbRow[]
        ).filter((r) => r.id.startsWith(idOrPrefix));
        for (const c of candidates) {
          prefixHits.push({ ref, storeFile, row: toRawSourceRow(c) });
        }
      }
    } finally {
      db.close();
    }
  }
  if (prefixHits.length === 1) return prefixHits[0];
  if (prefixHits.length > 1) {
    throw new TierkeepError(
      `ambiguous id prefix '${idOrPrefix}' — matches ${prefixHits.length}: ${prefixHits
        .map((h) => `${h.row.id} (${h.ref.tier})`)
        .join(", ")}`,
      2,
    );
  }
  throw new NotFoundError(
    `no raw source ${idOrPrefix} in the read cascade (searched: ${
      searched.join(", ") || "no stores in range"
    })`,
  );
}

/** Delete a raw source with a recoverable snapshot, without memory history. */
export function deleteRawSource(
  cwd: string,
  id: string,
  opts: { noHome?: boolean } = {},
): FoundRawSource {
  const found = findRawSource(cwd, id, opts);
  trashRawSource(found.ref, found.row.id);
  return found;
}
