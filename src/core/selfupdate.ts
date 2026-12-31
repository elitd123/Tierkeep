import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERSION } from "../version";
import { TierkeepError } from "./errors";
import { isDevRuntime, pmManagedHint, probeWritable } from "./home";
import { type InstallTarget, installBuilt } from "./install";
import { binaryFileName, isWindows } from "./platform";
import { assertPlainFile, writePrivateFile } from "./privateFiles";

/** Source updates run only on a human CLI request. MCP cannot install software. */
export const HTTPS_SOURCE_URL = "https://github.com/elitd123/Tierkeep.git";
export const SSH_SOURCE_URL = "git@github.com:elitd123/Tierkeep.git";
export const UPDATE_CACHE_FILE = "update-check.json";
export const INSTALL_META_FILE = "install.json";
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Numeric semver-ish compare: 0.2.10 > 0.2.2. Missing segments count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((s) => Number.parseInt(s, 10) || 0);
  const pb = b.split(".").map((s) => Number.parseInt(s, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0;
}

/**
 * Where update metadata lives. The cache describes the *binary install*, so
 * it sits in the binary's own directory, not the data home — TIERKEEP_HOME
 * relocates memories, not the install. Dev runtime without TIERKEEP_HOME:
 * null, and update checks become a no-op.
 */
export function updateCacheDir(): string | null {
  if (!isDevRuntime()) {
    try {
      return path.dirname(realpathSync(process.execPath));
    } catch {
      return null;
    }
  }
  if (process.env.TIERKEEP_HOME) return path.resolve(process.env.TIERKEEP_HOME);
  return null;
}

export interface UpdateStatus {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  error: string | null;
}

interface CacheFile {
  checkedAt?: string;
  latest?: string;
  error?: string;
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value);
}

export function readUpdateCache(dir: string): CacheFile | null {
  try {
    const file = path.join(dir, UPDATE_CACHE_FILE);
    if (!assertPlainFile(file)) return null;
    const cache = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof cache?.checkedAt !== "string" ||
      !Number.isFinite(Date.parse(cache.checkedAt))
    )
      return null;
    if (isVersion(cache.latest))
      return { checkedAt: cache.checkedAt, latest: cache.latest };
    // Never pass old Git diagnostics (including repository URLs) back to clients.
    if (typeof cache.error === "string")
      return { checkedAt: cache.checkedAt, error: "update check failed" };
    return null;
  } catch {
    return null;
  }
}

export function writeUpdateCache(dir: string, cache: CacheFile): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivateFile(
      path.join(dir, UPDATE_CACHE_FILE),
      `${JSON.stringify(cache, null, 2)}\n`,
    );
  } catch {
    // A read-only cache location must never break a memory command.
  }
}

/** Only an explicit opt-in permits background network access. */
export function updateCheckEnabled(): boolean {
  return process.env.TIERKEEP_UPDATE_CHECK === "1";
}

/**
 * Candidate git remotes, most specific first: the test/mirror override, then
 * the remote the install was originally cloned from (recorded by
 * scripts/install.ts in install.json — SSH users stay on SSH), then the
 * anonymous-HTTPS and SSH forms of the canonical repo.
 */
export function sourceUrlCandidates(installDir?: string | null): string[] {
  // The override is strict: tests and mirrors get exactly the source they
  // named, never a silent fallthrough to the canonical repo.
  if (process.env.TIERKEEP_UPDATE_SOURCE_URL) {
    const source = updateSource(process.env.TIERKEEP_UPDATE_SOURCE_URL);
    if (!source)
      throw new TierkeepError(
        "invalid update source (use HTTPS, SSH or an absolute local path)",
      );
    return [source];
  }
  const urls: string[] = [];
  if (installDir) {
    const file = path.join(installDir, INSTALL_META_FILE);
    if (assertPlainFile(file)) {
      let meta: unknown;
      try {
        meta = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        throw new TierkeepError("invalid install metadata");
      }
      if (
        meta &&
        typeof meta === "object" &&
        "sourceUrl" in meta &&
        typeof meta.sourceUrl === "string" &&
        meta.sourceUrl
      ) {
        const source = updateSource(meta.sourceUrl);
        if (source) urls.push(source);
      }
    }
  }
  for (const url of [HTTPS_SOURCE_URL, SSH_SOURCE_URL]) {
    if (!urls.includes(url)) urls.push(url);
  }
  return urls;
}

/** Never persist credentials, URL parameters, or fragments from git config. */
export function sanitizeUrl(value: string): string {
  if (!value || /[\p{Cc}\p{Cf}]/u.test(value) || value !== value.trim())
    return "";
  if (path.isAbsolute(value)) return value;
  if (/^[\w.][\w.-]*@[\w.][\w.-]*:[\w./~-]+$/.test(value)) return value;
  try {
    const parsed = new URL(value);
    if (
      !["https:", "http:", "ssh:"].includes(parsed.protocol) ||
      !parsed.hostname ||
      parsed.hostname.startsWith("-")
    )
      return "";
    if (parsed.protocol !== "ssh:") parsed.username = "";
    else if (parsed.username && !/^[\w.][\w.-]*$/.test(parsed.username))
      return "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function updateSource(value: string): string {
  const clean = sanitizeUrl(value);
  return clean.startsWith("http:") ? "" : clean;
}

/** Pin Git to this checkout. Archives must never inherit an enclosing remote. */
export function checkoutSource(repoDir: string): string {
  const git = spawnSync(
    "git",
    ["--git-dir=.git", "config", "--local", "--get", "remote.origin.url"],
    { cwd: repoDir, encoding: "utf8" },
  );
  return git.status === 0 ? updateSource(git.stdout.trimEnd()) : "";
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "https:ssh:file",
  };
}

/** Never block the event loop on the network: serve shares one thread. */
function spawnAsync(
  cmd: string,
  args: string[],
  timeoutMs: number,
  cwd: string,
): Promise<{ status: number | null; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    // Kill the entire process group on timeout, including credential helpers.
    const child: ChildProcess = spawn(cmd, args, {
      env: gitEnv(),
      cwd,
      stdio: "ignore",
      detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (!child.pid) return;
      if (isWindows) {
        // Negative pgid is POSIX-only; taskkill /T takes the whole tree.
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise({ status: 1, timedOut });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, timedOut });
    });
  });
}

const CLONE_TIMEOUT_MS = 30_000;

/**
 * Shallow-clone the latest main into destDir/src. Returns the cloned dir and
 * the version from its package.json. Tries each candidate remote in order.
 * Async with a hard timeout per attempt: a stalled remote must never wedge
 * the single-threaded dashboard server or hang the CLI forever.
 */
export async function cloneLatestSource(
  destDir: string,
  installDir = updateCacheDir(),
): Promise<{
  sourceDir: string;
  version: string;
}> {
  const errors: string[] = [];
  for (const url of sourceUrlCandidates(installDir)) {
    const target = path.join(destDir, "src");
    rmSync(target, { recursive: true, force: true });
    const res = await spawnAsync(
      "git",
      [
        "clone",
        "--depth",
        "1",
        "--no-local",
        "--branch",
        "main",
        "--",
        url,
        target,
      ],
      CLONE_TIMEOUT_MS,
      destDir,
    );
    if (res.status !== 0) {
      const detail = res.timedOut
        ? `clone timed out after ${CLONE_TIMEOUT_MS / 1000}s`
        : "clone failed";
      errors.push(detail);
      continue;
    }
    try {
      const manifest = JSON.parse(
        readFileSync(path.join(target, "package.json"), "utf8"),
      ) as { version?: unknown };
      if (isVersion(manifest.version)) {
        return { sourceDir: target, version: manifest.version };
      }
      errors.push("package.json has no valid version");
    } catch {
      errors.push("cannot read package.json");
    }
  }
  throw new TierkeepError(
    `could not fetch the latest source — ${errors.join("; ") || "no remotes tried"}`,
  );
}

export type VersionProbe = () => Promise<string>;

/**
 * mkdtemp under the long-form temp root. os.tmpdir() on Windows can be an
 * 8.3 short path (RUNNER~1 style) when the profile name is long. Vite
 * realpath-resolves its build inputs but not config.root (vitejs/vite#10802),
 * so a short-form root makes the dashboard build fail with html-inline-proxy
 * load errors. realpathSync.native is the same primitive vite uses, so the
 * workspace root and vite's input canonicalization agree. Bun's plain
 * realpathSync does not expand 8.3 aliases.
 */
function mkdtempLong(prefix: string): string {
  return mkdtempSync(path.join(realpathSync.native(os.tmpdir()), prefix));
}

/** The default probe: clone once, read the version, clean up. */
let probeInFlight: Promise<string> | undefined;

export function probeLatestVersion(): Promise<string> {
  probeInFlight ??= probeOnce().finally(() => {
    probeInFlight = undefined;
  });
  return probeInFlight;
}

async function probeOnce(): Promise<string> {
  const work = mkdtempLong("tierkeep-probe-");
  try {
    return (await cloneLatestSource(work)).version;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function toStatus(latest: string | null, error: string | null): UpdateStatus {
  return {
    current: VERSION,
    latest,
    updateAvailable: latest !== null && isNewerVersion(latest, VERSION),
    checkedAt: new Date().toISOString(),
    error,
  };
}

export interface CheckOptions {
  cacheDir?: string | null;
  /** Ignore the cache TTL and hit the network. */
  force?: boolean;
  probe?: VersionProbe;
  now?: number;
}

/**
 * Cached best-effort check. Fresh cache wins; a stale or missing cache means
 * one clone. Failures are cached too, so an offline machine retries at most
 * once per TTL instead of on every command.
 */
export async function checkForUpdate(
  opts: CheckOptions = {},
): Promise<UpdateStatus> {
  const dir = opts.cacheDir === undefined ? updateCacheDir() : opts.cacheDir;
  const now = opts.now ?? Date.now();
  if (dir) {
    const cached = readUpdateCache(dir);
    if (
      !opts.force &&
      cached?.checkedAt &&
      now >= Date.parse(cached.checkedAt) &&
      now - Date.parse(cached.checkedAt) < CACHE_TTL_MS
    ) {
      const latest = cached.latest ?? null;
      return {
        current: VERSION,
        latest,
        updateAvailable: latest !== null && isNewerVersion(latest, VERSION),
        checkedAt: cached.checkedAt,
        error: cached.error ?? null,
      };
    }
  }
  let status: UpdateStatus;
  try {
    const version = await (opts.probe ?? probeLatestVersion)();
    if (!isVersion(version)) throw new TierkeepError("invalid version");
    status = toStatus(version, null);
  } catch (e) {
    status = toStatus(
      null,
      e instanceof TierkeepError || (opts.probe && e instanceof Error)
        ? e.message
        : "update check failed",
    );
  }
  if (dir) {
    writeUpdateCache(dir, {
      checkedAt: status.checkedAt ?? undefined,
      latest: status.latest ?? undefined,
      error: status.error ?? undefined,
    });
  }
  return status;
}

/** One-line human notice, or null when there is nothing to say. */
export function updateNoticeLine(status: UpdateStatus): string | null {
  if (!status.updateAvailable || !status.latest) return null;
  return `update available: ${status.current} → ${status.latest}   run: tierkeep update`;
}

/** Opportunistic notice for interactive output: cached, never throws. */
export async function cachedUpdateNotice(): Promise<string | null> {
  if (!updateCheckEnabled()) return null;
  try {
    return updateNoticeLine(await checkForUpdate());
  } catch {
    return null;
  }
}

/**
 * Validate the install target before any download or build: real install,
 * not package-manager-managed, writable, and Bun available for the build.
 */
export function checkInstallTarget(binaryPath: string): InstallTarget {
  const installDir = path.dirname(binaryPath);
  const pm = pmManagedHint(installDir);
  if (pm) {
    throw new TierkeepError(
      `install dir ${installDir} looks package-manager managed (${pm}) — update through the package manager instead`,
    );
  }
  if (!probeWritable(installDir)) {
    throw new TierkeepError(
      `install dir ${installDir} is not writable — fix permissions or reinstall with the documented installer`,
    );
  }
  const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (bun.error || bun.status !== 0) {
    throw new TierkeepError(
      "bun is required to build the update — install it from https://bun.sh",
    );
  }
  return { binaryPath, installDir };
}

function runStep(cmd: string, args: string[], cwd: string): void {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (res.error || res.status !== 0) {
    // Keep the head of the output as well as the tail: build tools print
    // the actual error first and a long stack after it, so a tail-only
    // slice can lose the one line that says what failed.
    const full = (res.stderr || res.stdout || "").trim();
    const detail =
      full.length <= 1200
        ? full
        : `${full.slice(0, 600)}\n[…]\n${full.slice(-560)}`;
    throw new TierkeepError(
      `update build failed: ${cmd} ${args.join(" ")}${detail ? ` — ${detail}` : ""}`,
    );
  }
}

/**
 * Build binary + dashboard from a source tree. Mirrors scripts/install.ts.
 * The web build uses vite's default web/dist rather than a redirected
 * --outDir: the tree is a throwaway clone anyway, and forwarding an absolute
 * path through two nested script layers mangles Windows paths. Returns the
 * built binary path and web output dir.
 */
export function buildSource(sourceDir: string): {
  binary: string;
  webDist: string | null;
} {
  runStep("bun", ["install", "--frozen-lockfile"], sourceDir);
  runStep("bun", ["run", "build"], sourceDir);
  const binary = path.join(sourceDir, "dist", binaryFileName());
  if (!existsSync(binary)) {
    throw new TierkeepError(
      `update build produced no dist/${binaryFileName()} binary`,
    );
  }
  let webDist: string | null = null;
  if (existsSync(path.join(sourceDir, "web"))) {
    runStep("bun", ["install", "--cwd", "web", "--frozen-lockfile"], sourceDir);
    runStep("bun", ["run", "build:web"], sourceDir);
    webDist = path.join(sourceDir, "web", "dist");
  }
  return { binary, webDist };
}

export interface PerformUpdateOptions {
  binaryPath: string;
  /** Override the clone for tests/offline rehearsal: a ready source tree. */
  sourceDir?: string;
  /** Override the version answer for tests. Ignored without sourceDir. */
  versionOverride?: string;
  force?: boolean;
  log?: (line: string) => void;
}

export interface UpdateOutcome {
  outcome: "updated" | "already-current";
  from: string;
  to: string;
  binaryPath: string;
}

/**
 * The version the update actually replaces. Normally the running binary is
 * the target and this equals VERSION; in a dev-runtime checkout the target is
 * the *installed* binary, and comparing against the checkout's VERSION would
 * skip or force the wrong update (review: source updates target another
 * installation).
 */
export function targetBinaryVersion(binaryPath: string): string {
  const res = spawnSync(binaryPath, ["--version"], { encoding: "utf8" });
  const out = res.stdout?.trim() ?? "";
  if (!res.error && res.status === 0 && isVersion(out)) return out;
  return VERSION;
}

/** The full update: guard, clone, build, verify, swap. Never half-swaps. */
export async function performUpdate(
  opts: PerformUpdateOptions,
): Promise<UpdateOutcome> {
  const log = opts.log ?? (() => {});
  const target = checkInstallTarget(opts.binaryPath);
  const current = targetBinaryVersion(target.binaryPath);
  let work: string | null = null;
  try {
    work = mkdtempLong("tierkeep-update-");
    let sourceDir: string;
    let latest: string;
    if (opts.sourceDir) {
      sourceDir = opts.sourceDir;
      latest =
        opts.versionOverride ??
        (
          JSON.parse(
            readFileSync(path.join(sourceDir, "package.json"), "utf8"),
          ) as { version: string }
        ).version;
    } else {
      log("checking latest version…");
      // One clone answers both questions: how new is main, and what to build.
      const cloned = await cloneLatestSource(work, target.installDir);
      sourceDir = cloned.sourceDir;
      latest = cloned.version;
    }
    if (!opts.force && !isNewerVersion(latest, current)) {
      return {
        outcome: "already-current",
        from: current,
        to: latest,
        binaryPath: target.binaryPath,
      };
    }
    log(`building tierkeep ${latest}…`);
    const built = buildSource(sourceDir);
    const verify = spawnSync(built.binary, ["--version"], {
      encoding: "utf8",
    });
    const builtVersion = verify.stdout?.trim();
    if (verify.error || verify.status !== 0 || builtVersion !== latest) {
      throw new TierkeepError(
        `built binary reports '${builtVersion ?? "no version"}', expected ${latest} — refusing to install`,
      );
    }
    installBuilt(built.binary, built.webDist, target);
    // Refresh install metadata and the cache: neither may outlive the upgrade.
    try {
      const metaPath = path.join(target.installDir, INSTALL_META_FILE);
      const meta = assertPlainFile(metaPath)
        ? JSON.parse(readFileSync(metaPath, "utf8"))
        : {};
      const sourceUrl =
        typeof meta?.sourceUrl === "string" ? updateSource(meta.sourceUrl) : "";
      const installedAt =
        typeof meta?.installedAt === "string" ? meta.installedAt : undefined;
      writePrivateFile(
        metaPath,
        `${JSON.stringify(
          {
            sourceUrl,
            installedAt,
            version: latest,
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
      );
    } catch {
      // Metadata is bookkeeping, never a reason to fail a finished swap.
    }
    writeUpdateCache(target.installDir, {
      checkedAt: new Date().toISOString(),
      latest,
    });
    return {
      outcome: "updated",
      from: current,
      to: latest,
      binaryPath: target.binaryPath,
    };
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
}
