import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readBrowseRows } from "../src/ui/tui";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;
let home: string;
let savedHomeEnv: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-listall-"));
  home = path.join(tmp, "home");
  mkdirSync(home);
  // In-process calls (readBrowseRows) resolve home from the env too.
  savedHomeEnv = process.env.TIERKEEP_HOME;
  process.env.TIERKEEP_HOME = home;
});

afterEach(() => {
  if (savedHomeEnv === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = savedHomeEnv;
  rmSync(tmp, { recursive: true, force: true });
});

function run(args: string[], cwd: string) {
  const env = { ...process.env, TIERKEEP_HOME: home };
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
}

describe("list --all", () => {
  test("shows memories from every registered repo, not just the cascade", () => {
    const a = path.join(tmp, "alpha");
    const b = path.join(tmp, "beta");
    mkdirSync(a);
    mkdirSync(b);
    expect(run(["init"], a).status).toBe(0);
    expect(run(["init"], b).status).toBe(0);
    expect(
      run(["remember", "decision", "alpha decision", "--scope", "repo"], a)
        .status,
    ).toBe(0);
    expect(
      run(["remember", "solution", "beta solution", "--scope", "repo"], b)
        .status,
    ).toBe(0);

    const out = run(["list", "--all", "--plain"], a);
    expect(out.status).toBe(0);
    // From alpha, beta's memory is only visible because of the registry.
    expect(out.stdout).toContain("alpha decision");
    expect(out.stdout).toContain("beta solution");
    expect(out.stdout).toContain("2 repos registered");
  });

  test("--all --json carries the repo path on every row", () => {
    const a = path.join(tmp, "alpha");
    mkdirSync(a);
    run(["init"], a);
    run(["remember", "decision", "alpha decision", "--scope", "repo"], a);
    const out = run(["list", "--all", "--json"], a);
    const rows = JSON.parse(out.stdout) as { body: string; repo: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toBe("alpha decision");
    // macOS tmpdir is behind a /var -> /private/var symlink.
    expect(rows[0]?.repo).toBe(realpathSync(a));
  });

  test("an empty registry says so instead of printing nothing", () => {
    const a = path.join(tmp, "alpha");
    mkdirSync(a);
    const out = run(["list", "--all", "--plain"], a);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("no repos registered");
  });
});

describe("readBrowseRows — the interactive default: cascade plus all repos", () => {
  test("skips a registered store whose marker became a symlink", () => {
    const repo = path.join(tmp, "linked");
    mkdirSync(repo);
    expect(run(["init"], repo).status).toBe(0);
    expect(run(["remember", "decision", "registered row"], repo).status).toBe(
      0,
    );
    const marker = path.join(repo, ".tierkeep");
    const moved = path.join(tmp, "moved");
    renameSync(marker, moved);
    symlinkSync(moved, marker);
    expect(readBrowseRows(repo, true)).toEqual({ rows: [], repos: [] });
  });

  test("unions the cwd cascade with every registered repo, deduped by id", () => {
    const a = path.join(tmp, "alpha");
    const b = path.join(tmp, "beta");
    mkdirSync(a);
    mkdirSync(b);
    expect(run(["init"], a).status).toBe(0);
    expect(run(["init"], b).status).toBe(0);
    run(["remember", "decision", "alpha decision", "--scope", "repo"], a);
    run(["remember", "decision", "beta decision", "--scope", "repo"], b);
    run(["remember", "fact", "cedar likes bun", "--scope", "user"], a);

    const { rows, repos } = readBrowseRows(a);
    // Registration order is not pinned — compare as a set.
    expect(repos.map((p) => realpathSync(p)).sort()).toEqual(
      [realpathSync(a), realpathSync(b)].sort(),
    );
    expect(rows).toHaveLength(3);
    const byBody = new Map(rows.map((r) => [r.row.body, r]));
    // The cascade copy wins: true tier tags, repo set when the store is a
    // registered root, undefined for the home store.
    const alphaRow = byBody.get("alpha decision");
    expect(alphaRow?.tier).toBe("repo");
    expect(alphaRow?.repo).toBe(realpathSync(a));
    const betaRow = byBody.get("beta decision");
    expect(betaRow?.tier).toBe("repo");
    expect(betaRow?.repo).toBe(realpathSync(b));
    const userRow = byBody.get("cedar likes bun");
    expect(userRow?.tier).toBe("user");
    expect(userRow?.repo).toBeUndefined();
  });

  test("from outside every root, the cascade contributes the home store only", () => {
    const a = path.join(tmp, "alpha");
    mkdirSync(a);
    run(["init"], a);
    run(["remember", "decision", "alpha decision", "--scope", "repo"], a);
    run(["remember", "fact", "cedar likes bun", "--scope", "user"], a);

    const { rows, repos } = readBrowseRows(tmp);
    expect(repos).toHaveLength(1);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.tier).sort()).toEqual(["repo", "user"]);
  });
});
