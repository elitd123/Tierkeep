import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TierkeepError } from "../src/core/errors";
import { MEMORY_KINDS, remember, type Tier } from "../src/core/remember";
import { collectRoots, initRoot } from "../src/core/root";
import { homeDbPath, openHomeStore, openStore } from "../src/db/store";

interface MemoryRow {
  id: string;
  kind: string;
  body: string;
  origin: string;
  provenance: string;
  sources: string;
  requested_tier: string | null;
  review_state: string;
}

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  // Hermetic: bun test's execPath is the dev runtime, so without TIERKEEP_HOME the
  // The development guard makes the user tier unavailable (as in production dev mode).
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-remember-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

function rowAt(
  open: (opts: { readonly?: boolean }) => Database,
  id: string,
): MemoryRow {
  const db = open({ readonly: true });
  try {
    return db.query("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow;
  } finally {
    db.close();
  }
}

/** The response carries exactly the five normative fields, nothing more. */
function expectRememberShape(res: ReturnType<typeof remember>): void {
  expect(Object.keys(res).sort()).toEqual([
    "downgraded",
    "id",
    "near_dup_hint",
    "requested_tier",
    "tier",
  ]);
  expect(res.id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
}

/** Run a capture that must throw, and hand back the TierkeepError for assertions. */
function mustThrow(fn: () => unknown): TierkeepError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(TierkeepError);
    return e as TierkeepError;
  }
  expect.unreachable();
  throw new Error("unreachable");
}

describe("remember scope resolution", () => {
  test("an uninitialized Git project cannot write repo scope into a shared parent", () => {
    initRoot(tmp);
    const project = path.join(tmp, "project");
    mkdirSync(project);
    expect(
      spawnSync("git", [
        "init",
        "-q",
        "--separate-git-dir",
        path.join(tmp, "git-metadata"),
        project,
      ]).status,
    ).toBe(0);
    expect(collectRoots(project, { noHome: true })).toEqual([
      { dir: path.resolve(tmp), tier: "tree" },
    ]);

    for (const requestedTier of ["repo", null] as const) {
      expect(() =>
        remember({
          cwd: project,
          kind: "fact",
          body: "project-private fact",
          requestedTier,
          origin: "mcp",
        }),
      ).toThrow(/repo scope requires an initialized Tierkeep root/);
    }
    const parent = openStore(tmp, { readonly: true });
    expect(parent.query("SELECT COUNT(*) AS n FROM memories").get()).toEqual({
      n: 0,
    });
    parent.close();

    const shared = remember({
      cwd: project,
      kind: "fact",
      body: "intentionally shared fact",
      requestedTier: "tree",
      origin: "mcp",
    });
    expect(shared.tier).toBe("tree");
    expect(shared.downgraded).toBe(false);
    initRoot(project);
    const privateMemory = remember({
      cwd: project,
      kind: "preference",
      body: "project-private preference",
      requestedTier: "repo",
      origin: "mcp",
    });
    expect(privateMemory.tier).toBe("repo");
    expect(rowAt((o) => openStore(project, o), privateMemory.id).body).toBe(
      "project-private preference",
    );
  });

  test("repo capture persists requested_tier and every column", () => {
    initRoot(tmp);
    const res = remember({
      cwd: tmp,
      kind: "decision",
      body: "we chose bun:sqlite over sql.js for the store",
      requestedTier: "repo",
      origin: "cli",
      source: "architecture notes",
      provenance: { harness: "vibe", session: "s1" },
    });
    expectRememberShape(res);
    expect(res.tier).toBe("repo");
    expect(res.requested_tier).toBe("repo");
    expect(res.downgraded).toBe(false);
    expect(res.near_dup_hint).toEqual([]);
    const row = rowAt((o) => openStore(tmp, o), res.id);
    expect(row.kind).toBe("decision");
    expect(row.body).toBe("we chose bun:sqlite over sql.js for the store");
    expect(row.origin).toBe("cli");
    expect(row.requested_tier).toBe("repo");
    expect(row.review_state).toBe("candidate");
    expect(JSON.parse(row.provenance)).toEqual({
      harness: "vibe",
      session: "s1",
    });
    expect(JSON.parse(row.sources)).toEqual(["architecture notes"]);
    // FTS triggers index the body: 'bun:sqlite' tokenizes to bun + sqlite.
    const db = openStore(tmp, { readonly: true });
    const hit = db
      .query(
        "SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH 'bun'",
      )
      .all() as { id: string }[];
    db.close();
    expect(hit.map((h) => h.id)).toContain(res.id);
  });

  test("CLI default (requestedTier null) lands repo, persists requested_tier NULL", () => {
    initRoot(tmp);
    const res = remember({
      cwd: tmp,
      kind: "fact",
      body: "the api rate-limits at 100 requests per minute",
      requestedTier: null,
      origin: "cli",
    });
    expect(res.tier).toBe("repo");
    expect(res.requested_tier).toBeNull();
    expect(res.downgraded).toBe(false);
    const row = rowAt((o) => openStore(tmp, o), res.id);
    expect(row.requested_tier).toBeNull();
    expect(JSON.parse(row.provenance)).toEqual({});
    expect(JSON.parse(row.sources)).toEqual([]);
  });

  test("tree without an ancestor falls back to repo with downgraded set", () => {
    initRoot(tmp);
    const res = remember({
      cwd: tmp,
      kind: "solution",
      body: "spawn bun child processes for hermetic tests",
      requestedTier: "tree",
      origin: "mcp",
    });
    expect(res.tier).toBe("repo");
    expect(res.requested_tier).toBe("tree");
    expect(res.downgraded).toBe(true);
    const row = rowAt((o) => openStore(tmp, o), res.id);
    expect(row.origin).toBe("mcp");
    expect(row.requested_tier).toBe("tree");
  });

  test("tree lands at the nearest initialized ancestor, not the repo", () => {
    initRoot(tmp);
    const nested = path.join(tmp, "proj");
    initRoot(nested);
    const res = remember({
      cwd: nested,
      kind: "decision",
      body: "portfolio-wide deployments go through the sync pipeline",
      requestedTier: "tree",
      origin: "mcp",
    });
    expect(res.tier).toBe("tree");
    expect(res.downgraded).toBe(false);
    // The row lives in the ancestor's store, not the repo's.
    const row = rowAt((o) => openStore(tmp, o), res.id);
    expect(row.body).toBe(
      "portfolio-wide deployments go through the sync pipeline",
    );
    // Read-write open: the repo store need not exist yet when nothing landed.
    const repoDb = openStore(nested, { create: true });
    const count = repoDb.query("SELECT COUNT(*) AS n FROM memories").get() as {
      n: number;
    };
    repoDb.close();
    expect(count.n).toBe(0);
  });

  test("user scope with TIERKEEP_HOME writes to home.sqlite", () => {
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-remember-home-"));
    process.env.TIERKEEP_HOME = home;
    try {
      // cwd does not even need to be a root: the user tier never walks up.
      const res = remember({
        cwd: tmp,
        kind: "preference",
        body: "the user prefers plain text over tables",
        requestedTier: "user",
        origin: "cli",
      });
      expect(res.tier).toBe("user");
      expect(res.requested_tier).toBe("user");
      expect(res.downgraded).toBe(false);
      expect(existsSync(homeDbPath(home))).toBe(true);
      const row = rowAt((o) => openHomeStore(home, o), res.id);
      expect(row.kind).toBe("preference");
      expect(row.requested_tier).toBe("user");
    } finally {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("user scope without TIERKEEP_HOME under the dev runtime is a loud error", () => {
    initRoot(tmp);
    const err = mustThrow(() =>
      remember({
        cwd: tmp,
        kind: "fact",
        body: "user works from berlin",
        requestedTier: "user",
        origin: "mcp",
      }),
    );
    expect(err.message).toContain("TIERKEEP_HOME");
    // Explicit error: the memory is refused, never silently dropped. The store
    // may not even exist yet (no write ever ran) — open read-write.
    const db = openStore(tmp, { create: true });
    const n = db.query("SELECT COUNT(*) AS n FROM memories").get() as {
      n: number;
    };
    db.close();
    expect(n.n).toBe(0);
  });

  test("unwritable/missing TIERKEEP_HOME is a loud error", () => {
    process.env.TIERKEEP_HOME = path.join(tmp, "no-such-home");
    try {
      const err = mustThrow(() =>
        remember({
          cwd: tmp,
          kind: "fact",
          body: "user works from berlin",
          requestedTier: "user",
          origin: "cli",
        }),
      );
      expect(err.message).toContain("not writable");
    } finally {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
    }
  });
});

describe("remember scope with a writable home", () => {
  /** Run with a writable TIERKEEP_HOME, so the user tier is available. */
  function withHome(fn: (home: string) => void): void {
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-policy-home-"));
    process.env.TIERKEEP_HOME = home;
    try {
      fn(home);
    } finally {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  }

  function countRows(db: Database): number {
    const n = db.query("SELECT COUNT(*) AS n FROM memories").get() as {
      n: number;
    };
    db.close();
    return n.n;
  }

  test("a fact asked for repo stays at repo; requested_tier keeps the ask", () => {
    initRoot(tmp);
    withHome((home) => {
      const res = remember({
        cwd: tmp,
        kind: "fact",
        body: "this project uses a custom test fixture",
        requestedTier: "repo",
        origin: "mcp",
      });
      expect(res.tier).toBe("repo");
      expect(res.requested_tier).toBe("repo");
      expect(res.downgraded).toBe(false);
      const row = rowAt((o) => openStore(tmp, o), res.id);
      expect(row.kind).toBe("fact");
      expect(row.requested_tier).toBe("repo");
      expect(countRows(openHomeStore(home, { readonly: true }))).toBe(0);
    });
  });

  test("a tree preference stays in the initialized parent", () => {
    initRoot(tmp);
    const repo = path.join(tmp, "project");
    initRoot(repo);
    withHome((home) => {
      const res = remember({
        cwd: repo,
        kind: "preference",
        body: "this portfolio prefers a shared lint config",
        requestedTier: "tree",
        origin: "mcp",
      });
      expect(res.tier).toBe("tree");
      expect(res.requested_tier).toBe("tree");
      expect(res.downgraded).toBe(false);
      expect(rowAt((o) => openStore(tmp, o), res.id).kind).toBe("preference");
      expect(countRows(openHomeStore(home, { readonly: true }))).toBe(0);
    });
  });

  test("the CLI default stays repo, requested_tier stays NULL", () => {
    initRoot(tmp);
    withHome((home) => {
      const res = remember({
        cwd: tmp,
        kind: "preference",
        body: "the user prefers plain text over tables",
        requestedTier: null,
        origin: "cli",
      });
      expect(res.tier).toBe("repo");
      expect(res.requested_tier).toBeNull();
      expect(rowAt((o) => openStore(tmp, o), res.id).requested_tier).toBeNull();
      expect(countRows(openHomeStore(home, { readonly: true }))).toBe(0);
    });
  });
});

describe("remember usage validation", () => {
  test("invalid kind and empty body are exit-2 usage errors", () => {
    initRoot(tmp);
    for (const kind of ["vibe", "", "Decision"]) {
      const err = mustThrow(() =>
        remember({
          cwd: tmp,
          kind,
          body: "x",
          requestedTier: "repo",
          origin: "cli",
        }),
      );
      expect(err.exitCode).toBe(2);
      expect(err.message).toContain("kinds:");
    }
    for (const body of ["", "   "]) {
      const err = mustThrow(() =>
        remember({
          cwd: tmp,
          kind: "decision",
          body,
          requestedTier: "repo",
          origin: "cli",
        }),
      );
      expect(err.exitCode).toBe(2);
      expect(err.message).toContain("empty");
    }
    // Nothing was captured by any of the rejected calls. Read-write open:
    // no accepted write means the store may not even exist yet.
    const db = openStore(tmp, { create: true });
    const n = db.query("SELECT COUNT(*) AS n FROM memories").get() as {
      n: number;
    };
    db.close();
    expect(n.n).toBe(0);
  });

  test("invalid scope is an exit-2 usage error listing the tiers", () => {
    initRoot(tmp);
    // The CLI passes --scope as an untyped string, so the core validates.
    const err = mustThrow(() =>
      remember({
        cwd: tmp,
        kind: "fact",
        body: "x",
        requestedTier: "wat" as Tier,
        origin: "cli",
      }),
    );
    expect(err.exitCode).toBe(2);
    expect(err.message).toContain("scopes: repo | tree | user");
  });

  test("kind message names the full valid set", () => {
    initRoot(tmp);
    const err = mustThrow(() =>
      remember({
        cwd: tmp,
        kind: "nope",
        body: "x",
        requestedTier: "repo",
        origin: "cli",
      }),
    );
    expect(err.message).toContain(MEMORY_KINDS.join(" | "));
  });

  test("no tierkeep root is a loud error (repo and tree both need one)", () => {
    initRoot(tmp);
    // cwd outside any root — TierkeepError exit 1, nothing written anywhere.
    const outside = mkdtempSync(path.join(tmpdir(), "tierkeep-none-"));
    try {
      for (const tier of ["repo", "tree"] as Tier[]) {
        const err = mustThrow(() =>
          remember({
            cwd: outside,
            kind: "decision",
            body: "x",
            requestedTier: tier,
            origin: "cli",
          }),
        );
        expect(err.message).toContain("no tierkeep root found");
      }
      // tmp was initialized but the capture ran from elsewhere: untouched.
      // Read-write open: no accepted write means the store may not exist yet.
      const db = openStore(tmp, { create: true });
      const n = db.query("SELECT COUNT(*) AS n FROM memories").get() as {
        n: number;
      };
      db.close();
      expect(n.n).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("remember near-duplicate hints", () => {
  test("a duplicate body hints back the top 3 stored near-dups, suggestion-only", () => {
    initRoot(tmp);
    const body = "the deploy pipeline runs migrations before the build step";
    for (let i = 0; i < 5; i++) {
      remember({
        cwd: tmp,
        kind: "fact",
        body,
        requestedTier: "repo",
        origin: "cli",
      });
    }
    const res = remember({
      cwd: tmp,
      kind: "fact",
      body,
      requestedTier: "repo",
      origin: "cli",
    });
    expect(res.near_dup_hint).toHaveLength(3);
    for (const h of res.near_dup_hint) {
      expect(Object.keys(h).sort()).toEqual(["id", "jaccard"]);
      expect(h.jaccard).toBe(1);
      const row = rowAt((o) => openStore(tmp, o), h.id);
      expect(row.body).toBe(body);
    }
    // Hinted, never merged or rejected: all six captures persist.
    const db = openStore(tmp, { readonly: true });
    const n = db.query("SELECT COUNT(*) AS n FROM memories").get() as {
      n: number;
    };
    db.close();
    expect(n.n).toBe(6);
  });

  test("a fresh body hints nothing; cross-store dupes are not noise", () => {
    initRoot(tmp);
    const res = remember({
      cwd: tmp,
      kind: "interest",
      body: "the user is curious about local-first software",
      requestedTier: "repo",
      origin: "cli",
    });
    expect(res.near_dup_hint).toEqual([]);
    // Same body at the user tier: the repo store's dup does not leak into the
    // capture-side check — cross-tier duplicates are placement data, not noise.
    const home = mkdtempSync(path.join(tmpdir(), "tierkeep-remember-home-"));
    process.env.TIERKEEP_HOME = home;
    try {
      const userRes = remember({
        cwd: tmp,
        kind: "interest",
        body: "the user is curious about local-first software",
        requestedTier: "user",
        origin: "mcp",
      });
      expect(userRes.tier).toBe("user");
      expect(userRes.near_dup_hint).toEqual([]);
    } finally {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
