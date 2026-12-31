import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-remember-cli-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// TIERKEEP_HOME is always deleted from the child env first (hermetic: every spawn
// runs as the dev runtime from bun test), then the per-call overrides apply.
function run(args: string[], cwd = tmp, env: Record<string, string> = {}) {
  const childEnv = { ...process.env };
  delete childEnv.TIERKEEP_HOME;
  Object.assign(childEnv, env);
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: childEnv,
  });
}

describe("tierkeep remember (CLI e2e)", () => {
  test("repo capture: default scope prints the tier, persists requested_tier NULL", () => {
    expect(run(["init"]).status).toBe(0);
    const r = run([
      "remember",
      "decision",
      "we",
      "use",
      "bun",
      "for",
      "everything",
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("tier: repo");
    expect(r.stdout).toContain("requested tier: none (cli default repo)");
    expect(r.stdout).toContain("downgraded: no");
    expect(r.stdout).toMatch(/^id: [0-9a-f-]{36}$/m);
    expect(r.stdout).toContain("near-dup hints: none");
    // No --scope: a default is not a placement decision — NULL on the row.
    const db = openStore(tmp, { readonly: true });
    const row = db
      .query("SELECT * FROM memories ORDER BY created_at")
      .get() as {
      kind: string;
      body: string;
      origin: string;
      requested_tier: string | null;
      provenance: string;
      sources: string;
    };
    db.close();
    expect(row.kind).toBe("decision");
    expect(row.body).toBe("we use bun for everything");
    expect(row.origin).toBe("cli");
    expect(row.requested_tier).toBeNull();
    expect(JSON.parse(row.provenance)).toEqual({});
    expect(JSON.parse(row.sources)).toEqual([]);
  });

  test("--scope user with TIERKEEP_HOME env captures into home.sqlite", () => {
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-cli-home-"));
    try {
      const r = run(
        ["remember", "preference", "terse answer style", "--scope", "user"],
        tmp,
        { TIERKEEP_HOME: home },
      );
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("tier: user");
      expect(r.stdout).toContain("requested tier: user");
      expect(r.stdout).toContain("downgraded: no");
      expect(existsSync(path.join(home, "home.sqlite"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--scope tree without an ancestor reports the repo downgrade", () => {
    run(["init"]);
    const r = run([
      "remember",
      "solution",
      "wrap sqlite in helpers",
      "--scope",
      "tree",
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("tier: repo");
    expect(r.stdout).toContain("requested tier: tree");
    expect(r.stdout).toContain("downgraded: yes");
  });

  test("a duplicate capture prints near-dup hints", () => {
    run(["init"]);
    const body = "export jsonl is the gate-two instrument";
    expect(run(["remember", "fact", body]).status).toBe(0);
    const r = run(["remember", "fact", body]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("near-dup hints:");
    expect(r.stdout).toMatch(/jaccard 1\.00/);
  });

  test("exit codes and messages: bad kind 2, missing body 2, bad scope 2, no root 1", () => {
    run(["init"]);
    const badKind = run(["remember", "vibe", "nope"]);
    expect(badKind.status).toBe(2);
    expect(badKind.stderr).toContain("invalid kind");
    const noBody = run(["remember", "decision"]);
    expect(noBody.status).toBe(2);
    expect(noBody.stderr).toContain("usage: tierkeep remember");
    const badScope = run(["remember", "decision", "x", "--scope", "wat"]);
    expect(badScope.status).toBe(2);
    expect(badScope.stderr).toContain("invalid scope");
    const outside = mkdtempSync(path.join(tmpdir(), "tierkeep-cli-none-"));
    try {
      const r = run(["remember", "decision", "x"], outside);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("no tierkeep root found");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("--root and --source flag through to the capture", () => {
    run(["init"]);
    const other = mkdtempSync(path.join(tmpdir(), "tierkeep-cli-other-"));
    try {
      run(["init", other]);
      const r = run([
        "remember",
        "question",
        "how do we split the stores",
        "--root",
        other,
        "--source",
        "docs/adr-7.md",
      ]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("tier: repo");
      const db = openStore(other, { readonly: true });
      const row = db.query("SELECT * FROM memories").get() as {
        body: string;
        sources: string;
      };
      db.close();
      expect(row.body).toBe("how do we split the stores");
      expect(JSON.parse(row.sources)).toEqual(["docs/adr-7.md"]);
      // --root redirected the write: the cwd root store stays empty.
      const cwdDb = openStore(tmp, { readonly: true });
      const n = cwdDb.query("SELECT COUNT(*) AS n FROM memories").get() as {
        n: number;
      };
      cwdDb.close();
      expect(n.n).toBe(0);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
