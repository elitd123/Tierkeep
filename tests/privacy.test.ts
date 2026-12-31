import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertSafeTempDir } from "../scripts/test-environment";
import { deleteMemory } from "../src/core/lookup";
import { remember } from "../src/core/remember";
import { initRoot } from "../src/core/root";
import { dbPath, homeDbPath, openStore } from "../src/db/store";

let repo: string;
let home: string;
let previous: string | undefined;
beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "tierkeep-private-"));
  home = path.join(repo, "data");
  mkdirSync(home);
  previous = process.env.TIERKEEP_HOME;
  process.env.TIERKEEP_HOME = home;
});
afterEach(() => {
  if (previous === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = previous;
  rmSync(repo, { recursive: true, force: true });
});

function git(...args: string[]) {
  const result = spawnSync(
    "git",
    ["-c", "core.fsmonitor=false", "-C", repo, ...args],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

describe("private files", () => {
  test("a later ignore exception cannot expose a new store", () => {
    git("init", "-q");
    writeFileSync(
      path.join(repo, ".gitignore"),
      ".tierkeep/\n!.tierkeep/\n!.tierkeep/**\n",
    );
    initRoot(repo);
    for (const file of [
      "config.json",
      "tierkeep.sqlite",
      "tierkeep.sqlite-wal",
      "trash.sqlite",
    ]) {
      git("check-ignore", "--no-index", path.join(".tierkeep", file));
    }
  });

  test("a nested override blocks initialization before creating a memory database", () => {
    git("init", "-q");
    const nested = path.join(repo, "nested");
    mkdirSync(nested);
    writeFileSync(
      path.join(nested, ".gitignore"),
      "!.tierkeep/\n!.tierkeep/**\n",
    );
    expect(() => initRoot(nested)).toThrow(/ignore/);
    expect(existsSync(dbPath(nested))).toBe(false);
    const ignore = path.join(repo, ".gitignore");
    const previousContent = readFileSync(ignore, "utf8");
    expect(() => initRoot(nested)).toThrow(/ignore/);
    expect(readFileSync(ignore, "utf8")).toBe(previousContent);
  });

  test("a linked ignore file cannot modify another file", () => {
    git("init", "-q");
    const other = path.join(repo, "other.txt");
    writeFileSync(other, "leave alone");
    linkSync(other, path.join(repo, ".gitignore"));
    expect(() => initRoot(repo)).toThrow(/linked|link/);
    expect(readFileSync(other, "utf8")).toBe("leave alone");
    expect(existsSync(dbPath(repo))).toBe(false);
  });

  test("an existing store with another hard link is rejected", () => {
    initRoot(repo);
    linkSync(dbPath(repo), path.join(repo, "other.sqlite"));
    expect(() => openStore(repo, { readonly: true }).close()).toThrow(/link/);
  });

  test.skipIf(process.platform === "win32")(
    "dangling symlinks cannot redirect initialization or sidecars",
    () => {
      const marker = path.join(repo, ".tierkeep");
      mkdirSync(marker);
      const external = path.join(repo, "other.db");
      symlinkSync(external, dbPath(repo));
      expect(() => initRoot(repo)).toThrow(/link/);
      expect(existsSync(external)).toBe(false);
      rmSync(dbPath(repo));
      symlinkSync(external, `${dbPath(repo)}-wal`);
      expect(() => initRoot(repo)).toThrow(/link/);
      expect(existsSync(external)).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "new stores, configuration, and deleted contents are private by default",
    () => {
      initRoot(repo);
      const memory = remember({
        cwd: repo,
        kind: "fact",
        body: "test",
        origin: "cli",
        requestedTier: "repo",
      });
      deleteMemory(repo, memory.id);
      const marker = path.join(repo, ".tierkeep");
      for (const file of [
        marker,
        dbPath(repo),
        path.join(marker, "config.json"),
        path.join(marker, "trash.sqlite"),
        homeDbPath(home),
        path.join(home, "tierkeep.config.json"),
      ]) {
        expect(statSync(file).mode & 0o077).toBe(0);
      }
    },
  );
});

test("the preload rejects a temp directory inside a memory tree", () => {
  initRoot(repo);
  expect(() => assertSafeTempDir(home)).toThrow(/Tierkeep root/);
});

test("the preload rejects Git worktrees before initialization", () => {
  git("init", "-q");
  const ignore = path.join(repo, ".gitignore");
  writeFileSync(ignore, "sentinel/\n");
  expect(() => assertSafeTempDir(home)).toThrow(/Git worktree/);
  expect(readFileSync(ignore, "utf8")).toBe("sentinel/\n");
  expect(existsSync(path.join(home, ".tierkeep"))).toBe(false);
});

test("the preload checks both sides of temporary directory links", () => {
  const worktree = path.join(repo, "worktree");
  mkdirSync(worktree);
  writeFileSync(path.join(worktree, ".git"), "gitdir: ../metadata\n");
  const nested = path.join(worktree, "temp");
  mkdirSync(nested);
  const inward = path.join(repo, "inward");
  const outward = path.join(worktree, "outward");
  symlinkSync(nested, inward, "junction");
  symlinkSync(home, outward, "junction");
  for (const dir of [inward, outward]) {
    expect(() => assertSafeTempDir(dir)).toThrow(/Git worktree/);
  }
});

test("fixture Git can initialize with an empty regular global config", () => {
  const config = process.env.GIT_CONFIG_GLOBAL;
  if (!config) throw new Error("Missing isolated Git config");
  expect(statSync(config).isFile()).toBe(true);
  expect(git("config", "--global", "--list").length).toBe(0);
  git("init", "-q");
  expect(git("config", "--get", "core.fsmonitor")).toBe("false");
});

test("the preload keeps inherited Git settings away from fixture writes", () => {
  const external = path.join(repo, "external");
  git("init", "-q", external);
  writeFileSync(path.join(external, "sentinel"), "keep");
  git("-C", external, "add", "sentinel");
  const gitDir = path.join(external, ".git");
  const index = path.join(gitDir, "index");
  const before = readFileSync(index);
  const fixture = path.join(repo, "fixture");
  git("init", "-q", fixture);
  for (const dir of [external, fixture]) {
    writeFileSync(path.join(dir, "sample"), "fixture");
  }
  const config = path.join(repo, "inherited.config");
  writeFileSync(config, "[test]\n  inherited = true\n");
  const result = spawnSync(
    process.execPath,
    [
      "--no-env-file",
      "--preload",
      path.resolve(import.meta.dir, "../scripts/test-environment.ts"),
      "-e",
      `import { spawnSync } from "node:child_process";
       const git = (...args) => spawnSync("git", ["-c", "core.fsmonitor=false", ...args], { stdio: "ignore" }).status;
       if (git("add", "sample") !== 0 || git("config", "--get", "test.inherited") !== 1) process.exit(1);`,
    ],
    {
      cwd: fixture,
      env: {
        ...process.env,
        GIT_DIR: gitDir,
        GIT_COMMON_DIR: gitDir,
        GIT_WORK_TREE: external,
        GIT_INDEX_FILE: index,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_SYSTEM: config,
        GIT_CONFIG_NOSYSTEM: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "test.inherited",
        GIT_CONFIG_VALUE_0: "true",
      },
      encoding: "utf8",
    },
  );
  expect(readFileSync(index).equals(before)).toBe(true);
  expect(result.status).toBe(0);
  expect(git("-C", fixture, "ls-files")).toBe("sample");
});

test("the release check refuses to verify an enclosing project instead of an archive", () => {
  git("init", "-q");
  const archive = path.join(repo, "archive");
  writeFileSync(path.join(repo, ".gitignore"), "private/\n");
  const script = path.join(archive, "scripts", "check-privacy.ts");
  mkdirSync(path.dirname(script), { recursive: true });
  copyFileSync(
    path.resolve(import.meta.dir, "../scripts/check-privacy.ts"),
    script,
  );
  copyFileSync(
    path.resolve(import.meta.dir, "../.gitignore"),
    path.join(archive, ".gitignore"),
  );
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Git index");
});

test("the release check detects force-added local files without logging their names", () => {
  git("init", "-q");
  const scripts = path.join(repo, "scripts");
  mkdirSync(scripts);
  const check = path.join(scripts, "check-privacy.ts");
  copyFileSync(
    path.resolve(import.meta.dir, "../scripts/check-privacy.ts"),
    check,
  );
  copyFileSync(
    path.resolve(import.meta.dir, "../.gitignore"),
    path.join(repo, ".gitignore"),
  );
  const run = () =>
    spawnSync(process.execPath, [check], { cwd: repo, encoding: "utf8" });
  git("add", "scripts/check-privacy.ts", ".gitignore");
  expect(run().status).toBe(0);
  const files = [
    ".env.local",
    ".tierkeep/home.sqlite-wal",
    ".pi/agent/mcp.json",
    "exports/notes.md",
    "notes.jsonl",
    "backup.sqlite-journal",
    "old-history.bundle",
    "backup.zip",
    "private/personal.md",
  ];
  for (const entry of files) {
    const target = path.join(repo, entry);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "sample");
    git("check-ignore", entry);
    git("add", "-f", entry);
  }
  const rejected = run();
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toContain(`${files.length} ignored file(s)`);
  expect(rejected.stderr).not.toContain("personal.md");
});
