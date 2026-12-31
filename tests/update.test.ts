import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateMemoryBody } from "../src/core/lookup";
import { remember } from "../src/core/remember";
import { initRoot } from "../src/core/root";
import { openStore } from "../src/db/store";

let tmp: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  delete process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-update-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome !== undefined) process.env.TIERKEEP_HOME = savedHome;
});

function capture(body: string): string {
  initRoot(tmp);
  return remember({
    cwd: tmp,
    kind: "decision",
    body,
    requestedTier: "repo",
    origin: "cli",
  }).id;
}

function row(id: string) {
  const db = openStore(tmp, { readonly: true });
  try {
    return db
      .query("SELECT body, body_norm, updated_at FROM memories WHERE id = ?")
      .get(id) as { body: string; body_norm: string; updated_at: string };
  } finally {
    db.close();
  }
}

describe("updateMemoryBody", () => {
  test("rewrites body and body_norm, and the new words become searchable", () => {
    const id = capture("use sqlite for the store");
    const before = row(id);
    const result = updateMemoryBody(tmp, id, "use postgres for the store");

    expect(result.row.body).toBe("use postgres for the store");
    const after = row(id);
    expect(after.body).toBe("use postgres for the store");
    // Folded copy follows the body, or FTS would keep matching the old words.
    expect(after.body_norm).toBe("use postgres for the store");
    expect(after.updated_at >= before.updated_at).toBe(true);

    const db = openStore(tmp, { readonly: true });
    try {
      const hits = db
        .query(
          "SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH 'postgres'",
        )
        .all() as { id: string }[];
      const stale = db
        .query(
          "SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH 'sqlite'",
        )
        .all() as { id: string }[];
      expect(hits.map((h) => h.id)).toContain(id);
      expect(stale).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("accepts an id prefix, the way the list shows it", () => {
    const id = capture("short id edit");
    expect(updateMemoryBody(tmp, id.slice(0, 8), "edited").row.id).toBe(id);
  });

  test("an empty body is a usage error and leaves the row alone", () => {
    const id = capture("keep me");
    expect(() => updateMemoryBody(tmp, id, "   ")).toThrow(/must not be empty/);
    expect(row(id).body).toBe("keep me");
  });

  test("an unknown id is loud, not a silent no-op", () => {
    capture("something");
    expect(() => updateMemoryBody(tmp, "nosuchid", "x")).toThrow(
      /no memory nosuchid/,
    );
  });
});
