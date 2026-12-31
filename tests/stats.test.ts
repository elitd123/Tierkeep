import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initRoot } from "../src/core/root";
import { openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "../src/cli/index.ts");
let tmp: string;
let repo: string;
let home: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-stats-"));
  repo = path.join(tmp, "repo");
  home = path.join(tmp, "home");
  mkdirSync(home);
  const previousHome = process.env.TIERKEEP_HOME;
  process.env.TIERKEEP_HOME = home;
  try {
    initRoot(tmp);
    initRoot(repo);
    openHomeStore(home, { create: true }).close();
  } finally {
    if (previousHome === undefined) delete process.env.TIERKEEP_HOME;
    else process.env.TIERKEEP_HOME = previousHome;
  }
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function run(...args: string[]) {
  const child = Bun.spawn([process.execPath, CLI, "stats", ...args], {
    cwd: repo,
    env: { ...process.env, TIERKEEP_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, status };
}

type Tier = "repo" | "tree" | "user";
function seed(
  tier: Tier,
  id: string,
  kind: string,
  body: string,
  requested: Tier | null = null,
) {
  const db =
    tier === "user"
      ? openHomeStore(home)
      : openStore(tier === "repo" ? repo : tmp);
  db.query(
    "INSERT INTO memories (id, kind, body, origin, requested_tier) VALUES (?, ?, ?, 'cli', ?)",
  ).run(id, kind, body, requested);
  db.close();
}

describe("tierkeep stats", () => {
  test("empty cascade", async () => {
    const result = await run();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("no memories in range");
  });

  test("counts and placement exclude default captures and count downgrades", async () => {
    seed("repo", "r1", "decision", "downgraded tree decision", "tree");
    seed("repo", "r2", "fact", "default repo fact");
    seed("tree", "t1", "solution", "ancestor solution", "tree");
    seed("user", "u1", "fact", "personal fact", "user");
    const text = await run();
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("total: 4");
    expect(text.stdout).toContain("by tier: repo 2 · tree 1 · user 1");
    expect(text.stdout).toContain("fact 2");
    expect(text.stdout).toContain("decision 1");
    expect(text.stdout).toContain("solution 1");
    expect(text.stdout).toContain("requested != landed: 33.3% (1/3)");
    expect(text.stdout).toContain("fact/preference at user: 100.0% (1/1)");
    const result = await run("--json");
    expect(result.status).toBe(0);
    const stats = JSON.parse(result.stdout);
    expect(stats.total).toBe(4);
    expect(stats.by_tier).toEqual({ repo: 2, tree: 1, user: 1 });
    expect(stats.by_kind).toEqual({ decision: 1, fact: 2, solution: 1 });
    expect(stats.placement).toEqual({
      decided: 3,
      mismatched: 1,
      mismatch_rate: 1 / 3,
      user_kind_decided: 1,
      user_kind_at_user: 1,
      user_kind_rate: 1,
    });
  });

  test("near duplicates count across tiers at the threshold, not within one store", async () => {
    seed("repo", "r1", "fact", "alpha bravo charlie delta");
    seed("tree", "t1", "fact", "alpha bravo charlie delta echo");
    let result = await run("--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).cross_tier_near_duplicates).toEqual({
      threshold: 0.8,
      pairs: 1,
      duplicates: 1,
      rate: 1,
    });

    // Replace the tree row with the same near-duplicate in the repo store.
    const tree = openStore(tmp);
    tree.query("DELETE FROM memories WHERE id = ?").run("t1");
    tree.close();
    seed("repo", "r2", "fact", "alpha bravo charlie delta echo");
    result = await run("--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).cross_tier_near_duplicates).toEqual({
      threshold: 0.8,
      pairs: 0,
      duplicates: 0,
      rate: null,
    });
  });

  test("empty JSON has the documented shape and null zero-denominator rates", async () => {
    const result = await run("--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      total: 0,
      by_tier: { repo: 0, tree: 0, user: 0 },
      by_kind: {},
      placement: {
        decided: 0,
        mismatched: 0,
        mismatch_rate: null,
        user_kind_decided: 0,
        user_kind_at_user: 0,
        user_kind_rate: null,
      },
      cross_tier_near_duplicates: {
        threshold: 0.8,
        pairs: 0,
        duplicates: 0,
        rate: null,
      },
      never_used: 0,
      questions_open: 0,
    });
  });
});
