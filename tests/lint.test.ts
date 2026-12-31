import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { lintCommand } from "../src/cli/commands/lint";
import { writeGlobalConfig } from "../src/core/globalConfig";
import { addLink } from "../src/core/links";
import { type LintCheck, lintStores } from "../src/core/lint";
import { remember } from "../src/core/remember";
import { initRoot } from "../src/core/root";
import { dbPath, openHomeStore, openStore } from "../src/db/store";

/**
 * `tierkeep lint` is not registered in cli/index.ts (the orchestrator wires
 * it), so these tests call lintCommand/lintStores in-process, the way
 * tests/links.test.ts drives linkCommand.
 */

const NOW = new Date("2026-06-01T12:00:00Z");
// Half-life 10d → the stale threshold is 3 × 10 = 30 days.
const HALF_LIFE = 10;

let tmp: string;
let home: string;
let savedHome: string | undefined;
let origCwd: string;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  origCwd = process.cwd();
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-lint-"));
  home = path.join(tmp, "home");
  mkdirSync(home);
  process.env.TIERKEEP_HOME = home;
  writeGlobalConfig(home, {
    decayHalfLifeDays: HALF_LIFE,
    usageTracking: true,
  });
  openHomeStore(home, { create: true }).close();
  initRoot(tmp);
  process.chdir(tmp);
});

afterEach(() => {
  process.chdir(origCwd);
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = savedHome;
});

interface SeedRow {
  id: string;
  kind: string;
  body: string;
  questionStatus?: string | null;
  createdAt?: string;
  lastUsedAt?: string | null;
}

function insertRows(db: Database, rows: SeedRow[]): void {
  const stmt = db.query(
    `INSERT INTO memories (id, kind, body, review_state, origin, provenance,
       question_status, requested_tier, sources, created_at, updated_at,
       last_used_at, use_count)
     VALUES (?, ?, ?, 'candidate', 'cli', '{}', ?, NULL, '[]', ?, ?, ?, 0)`,
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.kind,
      r.body,
      r.questionStatus ?? null,
      r.createdAt ?? NOW.toISOString(),
      r.createdAt ?? NOW.toISOString(),
      r.lastUsedAt ?? null,
    );
  }
}

/** Run an async command with console.log captured (for --json output). */
async function capture(
  fn: () => Promise<number>,
): Promise<{ out: string; code: number }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const code = await fn();
    return { out: lines.join("\n"), code };
  } finally {
    console.log = orig;
  }
}

function issuesOf(check: LintCheck, cwd = tmp) {
  return lintStores({ cwd, now: NOW }).issues.filter((i) => i.check === check);
}

describe("lint checks", () => {
  test("dangling link (FK ON DELETE SET NULL) is an error and exits 1", async () => {
    const db = openStore(tmp);
    insertRows(db, [
      { id: "m-aaa", kind: "decision", body: "alpha decision one" },
      { id: "m-bbb", kind: "decision", body: "beta decision two" },
    ]);
    const { id: linkId } = addLink(db, "m-aaa", "m-bbb", "see_also", {
      origin: "cli",
    });
    // Simulate the delete that leaves the link dangling. 006 declares the
    // endpoints NOT NULL, so with FK ON the delete itself would fail the
    // NOT NULL constraint; the rows that actually survive a delete are
    // written by a connection without FK enforcement (FK OFF), which leaves
    // the endpoint pointing at the now-missing memory.
    db.exec("PRAGMA foreign_keys=OFF");
    db.query("DELETE FROM memories WHERE id = 'm-aaa'").run();
    const row = db
      .query("SELECT from_id, to_id FROM links WHERE id = ?")
      .get(linkId) as { from_id: string | null; to_id: string | null };
    expect(row.from_id).toBe("m-aaa"); // stale: no such memory anymore
    expect(row.to_id).toBe("m-bbb");
    db.close();

    const result = lintStores({ cwd: tmp, now: NOW });
    const dangling = result.issues.filter((i) => i.check === "dangling-link");
    expect(dangling).toHaveLength(1);
    expect(dangling[0].severity).toBe("error");
    expect(dangling[0].id).toBe(linkId);
    expect(dangling[0].store).toBe(dbPath(tmp)); // cwd passed as tmp directly
    expect(dangling[0].detail).toContain("deleted memory");
    expect(result.counts.error).toBe(1);
    // The surviving memory has only a dangling inbound link — still an orphan.
    expect(
      result.issues.some(
        (i) => i.check === "orphan-memory" && i.id === "m-bbb",
      ),
    ).toBe(true);

    const { code } = await capture(() => lintCommand([]));
    expect(code).toBe(1);
  });

  test("orphan memory is a warning and alone exits 0; a linked target is not an orphan", async () => {
    const db = openStore(tmp);
    insertRows(db, [
      { id: "m-aaa", kind: "fact", body: "alpha fact body words" },
      { id: "m-bbb", kind: "fact", body: "beta fact body words" },
    ]);
    db.close();
    // Both orphans before linking.
    expect(
      issuesOf("orphan-memory")
        .map((i) => i.id)
        .sort(),
    ).toEqual(["m-aaa", "m-bbb"]);
    const db2 = openStore(tmp);
    addLink(db2, "m-aaa", "m-bbb");
    db2.close();
    const orphans = issuesOf("orphan-memory");
    expect(orphans.map((i) => i.id)).toEqual(["m-aaa"]);
    expect(orphans[0].severity).toBe("warning");
    const { code } = await capture(() => lintCommand([]));
    expect(code).toBe(0);
  });

  test("open unanswered question is a warning; answered is not", () => {
    const db = openStore(tmp);
    insertRows(db, [
      {
        id: "q-open",
        kind: "question",
        body: "which database do we use",
        questionStatus: "open",
      },
      {
        id: "q-done",
        kind: "question",
        body: "which cache do we use",
        questionStatus: "answered",
      },
    ]);
    db.close();
    const captured = remember({
      cwd: tmp,
      kind: "question",
      body: "which runtime should we use",
      requestedTier: "repo",
      origin: "cli",
    });
    const open = issuesOf("open-question");
    expect(open.map((i) => i.id).sort()).toEqual(
      ["q-open", captured.id].sort(),
    );
    expect(open[0].severity).toBe("warning");
    expect(open[0].detail).toContain("open");
  });

  test("near-dup pair via findNearDuplicates is reported once per pair", () => {
    const db = openStore(tmp);
    insertRows(db, [
      { id: "d-aaa", kind: "fact", body: "alpha beta gamma delta epsilon" },
      { id: "d-bbb", kind: "fact", body: "alpha beta gamma delta epsilon" },
      { id: "d-ccc", kind: "fact", body: "completely unrelated words here" },
    ]);
    db.close();
    const dups = issuesOf("near-dup");
    expect(dups).toHaveLength(1); // the pair once, not twice
    expect(dups[0].severity).toBe("warning");
    expect(dups[0].id).toBe("d-aaa"); // smaller id first
    expect(dups[0].detail).toContain("d-bbb");
    expect(dups[0].detail).toContain("jaccard 1.000");
  });

  test("stale: age past 3 × decayHalfLifeDays from home config; last_used_at wins over created_at", () => {
    const db = openStore(tmp);
    insertRows(db, [
      {
        id: "s-old",
        kind: "fact",
        body: "ancient fact body words",
        createdAt: "2020-01-01T00:00:00Z",
      },
      {
        id: "s-used",
        kind: "fact",
        body: "old but recently used fact",
        createdAt: "2020-01-01T00:00:00Z",
        lastUsedAt: "2026-05-30T00:00:00Z", // 2d old at NOW → not stale
      },
      {
        id: "s-fresh",
        kind: "fact",
        body: "fresh fact body words",
        createdAt: "2026-05-20T00:00:00Z", // 12d old < 30d → not stale
      },
    ]);
    db.close();
    const stale = issuesOf("stale");
    expect(stale.map((i) => i.id)).toEqual(["s-old"]);
    expect(stale[0].detail).toContain("30d");
    expect(stale[0].detail).toContain(String(HALF_LIFE));
  });

  test("empty store: zero issues, exit 0, human summary line", async () => {
    const result = lintStores({ cwd: tmp, now: NOW });
    expect(result.issues).toEqual([]);
    expect(result.counts).toEqual({
      error: 0,
      warning: 0,
      total: 0,
      byCheck: {
        "dangling-link": 0,
        "orphan-memory": 0,
        "open-question": 0,
        "near-dup": 0,
        stale: 0,
      },
    });
    expect(result.stores.length).toBe(2); // repo + user home
    const { out, code } = await capture(() => lintCommand([]));
    expect(code).toBe(0);
    expect(out).toContain("0 issues across 2 stores (0 error, 0 warning)");
  });
});

describe("lint --json", () => {
  test("shape is { issues: [{severity,check,store,id,detail}], counts } and exit 1 on errors", async () => {
    const db = openStore(tmp);
    insertRows(db, [
      { id: "m-aaa", kind: "decision", body: "alpha decision one" },
      {
        id: "m-bbb",
        kind: "question",
        body: "beta question open",
        questionStatus: "open",
      },
    ]);
    const { id: linkId } = addLink(db, "m-aaa", "m-bbb");
    db.exec("PRAGMA foreign_keys=OFF"); // see the dangling-link test above
    db.query("DELETE FROM memories WHERE id = 'm-aaa'").run();
    db.close();

    const { out, code } = await capture(() => lintCommand(["--json"]));
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as {
      issues: Record<string, unknown>[];
      counts: Record<string, unknown>;
    };
    expect(Object.keys(parsed).sort()).toEqual(["counts", "issues"]);
    expect(parsed.issues.length).toBeGreaterThan(0);
    for (const issue of parsed.issues) {
      expect(Object.keys(issue).sort()).toEqual([
        "check",
        "detail",
        "id",
        "severity",
        "store",
      ]);
    }
    const dangling = parsed.issues.find((i) => i.check === "dangling-link");
    expect(dangling).toMatchObject({
      severity: "error",
      id: linkId,
      store: dbPath(realpathSync(tmp)),
    });
    expect(parsed.issues.some((i) => i.check === "open-question")).toBe(true);
    expect(parsed.counts.error).toBe(1);
    expect(parsed.counts.warning).toBeGreaterThan(0);
    expect(parsed.counts.total).toBe(parsed.issues.length);
  });

  test("warnings only → exit 0 with --json", async () => {
    const db = openStore(tmp);
    insertRows(db, [{ id: "m-111", kind: "fact", body: "lonely fact body" }]);
    db.close();
    const { out, code } = await capture(() => lintCommand(["--json"]));
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { counts: { error: number } };
    expect(parsed.counts.error).toBe(0);
  });
});
