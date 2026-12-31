import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { homeDbPath, openHomeStore, openStore } from "../db/store";
import {
  CONFIG_VERSION,
  isInitialized,
  loadConfig,
  type TierkeepConfig,
  tierkeepDir,
  writeConfig,
} from "./config";
import { TierkeepError } from "./errors";
import {
  DEFAULT_GLOBAL_CONFIG,
  globalConfigPath,
  writeGlobalConfig,
} from "./globalConfig";
import { probeWritable, resolveHome } from "./home";
import { assertPlainFile } from "./privateFiles";

/**
 * Register a root in the home store so `list --all` can find it later. Best
 * effort on purpose: a dev runtime without TIERKEEP_HOME has no home store, and
 * that must never turn `init` into a failure.
 */
export function registerRoot(rootDir: string): void {
  const home = resolveHome();
  if (!home || !probeWritable(home)) return;
  try {
    const db = openHomeStore(home, { create: true });
    try {
      db.query(
        "INSERT INTO roots (path, last_seen) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET last_seen = excluded.last_seen",
      ).run(path.resolve(rootDir), new Date().toISOString());
    } finally {
      db.close();
    }
  } catch {
    // A registry row is a convenience, never a correctness requirement.
  }
}

/** Every root that has registered itself, newest first. Empty without a home. */
export function readRoots(): { path: string; lastSeen: string }[] {
  const home = resolveHome();
  if (!home || !existsSync(homeDbPath(home))) return [];
  const db = openHomeStore(home, { readonly: true });
  try {
    const rows = db
      .query("SELECT path, last_seen FROM roots ORDER BY last_seen DESC")
      .all() as { path: string; last_seen: string }[];
    return rows.map((r) => ({ path: r.path, lastSeen: r.last_seen }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export interface InitResult {
  rootDir: string;
  rootId: string;
  created: boolean;
  gitignore: "appended" | "created" | "already-present" | "not-a-git-repo";
  /** Home half of `tierkeep init`: home never fails repo init. */
  homeBootstrap:
    | "created"
    | "existing"
    | "skipped-no-home"
    | "skipped-unwritable";
}

/**
 * Walk up from `start` to the nearest ancestor containing .tierkeep/config.json.
 * Returns null when no root is found. Never falls back to a global location.
 */
export function findRootDir(start: string): string | null {
  let cur = path.resolve(start);
  for (;;) {
    if (isInitialized(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Nearest Git worktree marker, including the .git file used by worktrees. */
export function findGitRoot(start: string): string | null {
  let cur = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(cur, ".git"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Root for the current invocation: explicit --root must be initialized;
 * otherwise nearest initialized ancestor of cwd. No root = error, never fallback.
 */
export function requireRoot(cwd: string, explicit?: string): string {
  if (explicit) {
    const r = path.resolve(explicit);
    if (!isInitialized(r)) {
      throw new TierkeepError(
        `--root is not an initialized tierkeep root: ${r} (run: tierkeep init ${r})`,
      );
    }
    return r;
  }
  const found = findRootDir(cwd);
  if (!found) {
    throw new TierkeepError(
      `no tierkeep root found from ${path.resolve(cwd)} (run: tierkeep init <dir>)`,
    );
  }
  return found;
}

/** A store in the read cascade. */
export interface RootRef {
  dir: string;
  tier: "repo" | "tree" | "user";
}

/**
 * Read cascade for `cwd`: every initialized ancestor
 * from the nearest up — `"cascade": false` stops the walk after that root —
 * then home last. A root above an uninitialized Git project is a tree, not
 * that project's repo. Under a dev runtime without TIERKEEP_HOME, the user
 * tier is absent.
 */
export function collectRoots(
  cwd: string,
  opts: { noHome?: boolean } = {},
): RootRef[] {
  const roots: RootRef[] = [];
  let cur = path.resolve(cwd);
  let crossedGitBoundary = false;
  for (;;) {
    if (isInitialized(cur)) {
      roots.push({
        dir: cur,
        tier: roots.length === 0 && !crossedGitBoundary ? "repo" : "tree",
      });
      if (!loadConfig(cur).cascade) break;
    }
    if (existsSync(path.join(cur, ".git"))) crossedGitBoundary = true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!opts.noHome) {
    const home = resolveHome();
    if (home) roots.push({ dir: home, tier: "user" });
  }
  return roots;
}

/**
 * Write target for scope=tree: the nearest initialized ancestor ABOVE
 * the repo root — null when there is none; the caller falls back to repo and
 * reports the downgrade.
 */
export function treeWriteTarget(repoRoot: string): string | null {
  return findRootDir(path.dirname(path.resolve(repoRoot)));
}

/** Resolve repo/tree writes without silently widening an uninitialized repo. */
export function scopedWriteTarget(
  cwd: string,
  scope: "repo" | "tree",
  explicit?: string,
): { dir: string; tier: "repo" | "tree"; downgraded: boolean } {
  const root = requireRoot(cwd, explicit);
  let inherited = false;
  if (!explicit) {
    let cur = path.resolve(cwd);
    while (cur !== root) {
      if (existsSync(path.join(cur, ".git"))) {
        inherited = true;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (scope === "repo" && inherited) {
    throw new TierkeepError(
      "repo scope requires an initialized Tierkeep root inside this Git project (run: tierkeep init)",
    );
  }
  if (scope === "tree") {
    const tree = inherited ? root : treeWriteTarget(root);
    if (tree) return { dir: tree, tier: "tree", downgraded: false };
    return { dir: root, tier: "repo", downgraded: true };
  }
  return { dir: root, tier: "repo", downgraded: false };
}

/**
 * Toplevel of the git repo enclosing `dir`, or null when `dir` sits in no
 * usable repo — not a repo, a broken .git, or git not installed.
 */
export function gitRepo(dir: string): string | null {
  const res = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
  });
  return res.status === 0 ? res.stdout.replace(/\r?\n$/, "") : null;
}

export function gitTracks(dir: string, entry: string): boolean {
  // No dir/.git precondition: git itself walks up to the enclosing repo,
  // so a tierkeep root nested in a parent repo is judged by that parent.
  const res = spawnSync(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-C",
      dir,
      "ls-files",
      "--error-unmatch",
      "--",
      entry,
    ],
    {
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
  if (res.status !== 0 && res.status !== 1 && findGitRoot(dir)) {
    throw new TierkeepError(
      "cannot verify Git tracking status in this worktree",
    );
  }
  return res.status === 0;
}

/**
 * Refuse to init over a `.tierkeep` that is tracked by git. Called BEFORE any
 * write: init that fails after writing the marker leaves a directory that
 * every later read treats as initialized, with no store behind it.
 */
function assertNotTracked(rootDir: string): void {
  if (gitTracks(rootDir, ".tierkeep")) {
    throw new TierkeepError(
      ".tierkeep is tracked by git; refusing to init. Untrack it first (git rm -r --cached .tierkeep)",
    );
  }
}

/** Ask Git for the effective rule, including nested files and negations. */
export function ignoresStore(rootDir: string): boolean {
  // Ignoring the directory prevents future sidecars, temporary files and
  // new store types from being re-included individually.
  const input =
    ".tierkeep/\0.tierkeep/config.json\0.tierkeep/tierkeep.sqlite\0";
  const check = spawnSync(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-C",
      rootDir,
      "check-ignore",
      "--no-index",
      "-z",
      "--stdin",
    ],
    {
      input,
      encoding: "utf8",
    },
  );
  return check.status === 0 && check.stdout === input;
}

function updateGitignore(rootDir: string): InitResult["gitignore"] {
  const repo = gitRepo(rootDir);
  if (!repo) {
    if (findGitRoot(rootDir)) {
      throw new TierkeepError(
        "cannot verify Git ignore rules in this worktree",
      );
    }
    return "not-a-git-repo";
  }
  const gi = path.join(repo, ".gitignore");
  const present = assertPlainFile(gi);
  if (present) {
    const content = readFileSync(gi, "utf8");
    const hasRule = content
      .split("\n")
      .some((line) => [".tierkeep/", ".tierkeep"].includes(line.trim()));
    if (hasRule && ignoresStore(rootDir)) return "already-present";
    if (content.trimEnd().split("\n").at(-1)?.trim() !== ".tierkeep/") {
      appendFileSync(gi, `${content.endsWith("\n") ? "" : "\n"}.tierkeep/\n`);
    }
  } else {
    writeFileSync(gi, ".tierkeep/\n", { flag: "wx" });
  }
  if (!ignoresStore(rootDir)) {
    throw new TierkeepError(
      "Git does not ignore .tierkeep/ here. Check nested .gitignore rules before initializing.",
    );
  }
  return present ? "appended" : "created";
}

/**
 * Home bootstrap: idempotent creation of config.json + home.sqlite
 * in the install home. Dev runtime without TIERKEEP_HOME skips no-home; an
 * unwritable home skips unwritable. Any failure mid-bootstrap warns and maps
 * to the same skip — the home was resolved but proved unusable; repo init
 * never fails over home.
 */
function bootstrapHome(): InitResult["homeBootstrap"] {
  const homeDir = resolveHome();
  if (!homeDir) return "skipped-no-home";
  if (!probeWritable(homeDir)) return "skipped-unwritable";
  try {
    const configExisted = existsSync(globalConfigPath(homeDir));
    const dbExisted = existsSync(homeDbPath(homeDir));
    if (!configExisted) writeGlobalConfig(homeDir, DEFAULT_GLOBAL_CONFIG);
    // create: true — bootstrap is the one place a store may come into being.
    openHomeStore(homeDir, { create: true }).close();
    return configExisted && dbExisted ? "existing" : "created";
  } catch (e) {
    console.error(
      `warn: home bootstrap failed in ${homeDir} (${e instanceof Error ? e.message : String(e)}) — repo init continues`,
    );
    return "skipped-unwritable";
  }
}

export function initRoot(dir: string): InitResult {
  const rootDir = path.resolve(dir);
  mkdirSync(rootDir, { recursive: true });
  // Both branches: a re-init of an already-tracked root must refuse too.
  assertNotTracked(rootDir);
  if (isInitialized(rootDir)) {
    const config = loadConfig(rootDir);
    const gitignore = updateGitignore(rootDir);
    // Re-init heals: a deleted store comes back, a missing ignore entry is
    // re-added. `init` is the only command allowed to create a store.
    openStore(rootDir, { create: true }).close();
    // Bootstrap first: registering opens the home store, and doing that before
    // the bootstrap would report "existing" for a home init just created.
    const homeBootstrap = bootstrapHome();
    registerRoot(rootDir);
    return {
      rootDir,
      rootId: config.rootId,
      created: false,
      gitignore,
      // The home half is idempotent, so re-init bootstraps it too.
      homeBootstrap,
    };
  }
  const marker = tierkeepDir(rootDir);
  // A symlinked marker would write the config and the store outside the
  // requested root, and every later read would follow the link. Refuse it.
  if (lstatSync(marker, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new TierkeepError(
      `.tierkeep is a symlink (${readlinkSync(marker)}); refusing to init through it — remove it first`,
    );
  }
  const gitignore = updateGitignore(rootDir);
  mkdirSync(marker, { recursive: true, mode: 0o700 });
  const config: TierkeepConfig = {
    version: CONFIG_VERSION,
    rootId: randomUUID(),
    createdAt: new Date().toISOString(),
    cascade: true,
    usageTracking: true,
  };
  // Exclusive create: a concurrent init loses the race and adopts the
  // winner's rootId instead of overwriting it.
  let final = config;
  try {
    writeConfig(rootDir, config, { exclusive: true });
  } catch (e) {
    if ((e as { code?: string }).code !== "EEXIST") throw e;
    final = loadConfig(rootDir);
  }
  // Create + migrate the store here, not in the CLI verb: every caller of
  // initRoot must end up with a usable root, never a marker with nothing
  // behind it.
  openStore(rootDir, { create: true }).close();
  const homeBootstrap = bootstrapHome();
  registerRoot(rootDir);
  return {
    rootDir,
    rootId: final.rootId,
    created: true,
    gitignore,
    homeBootstrap,
  };
}
