import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readHistory } from "../src/core/history";
import { deleteRawSource, ingestFile } from "../src/core/ingest";
import { addLink } from "../src/core/links";
import { deleteMemory, findMemory, updateMemoryBody } from "../src/core/lookup";
import { remember } from "../src/core/remember";
import { initRoot, type RootRef } from "../src/core/root";
import {
  findTrashed,
  purgeFromTrash,
  readRawTrash,
  readTrash,
  restoreFromTrash,
  trashPath,
} from "../src/core/trash";
import {
  dbPath,
  latestSchemaVersion,
  openHomeStore,
  openStore,
  schemaVersion,
} from "../src/db/store";

let tmp: string;
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-trash-"));
  home = path.join(tmp, "home");
  mkdirSync(home);
  process.env.TIERKEEP_HOME = home;
  initRoot(tmp);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = savedHome;
});

function capture(body: string): string {
  return remember({
    cwd: tmp,
    kind: "decision",
    body,
    requestedTier: "repo",
    origin: "cli",
  }).id;
}

const refs = (): RootRef[] => [{ dir: tmp, tier: "repo" }];

describe("trash", () => {
  test("a delete moves the row to trash.sqlite, not into oblivion", () => {
    const id = capture("delete me");
    deleteMemory(tmp, id);
    expect(existsSync(trashPath(dbPath(tmp)))).toBe(true);
    const rows = readTrash(refs());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(id);
    expect(rows[0]?.body).toBe("delete me");
    expect(rows[0]?.reason).toBe("deleted");
    // The live store is clean, so agents cannot reach it.
    const db = openStore(tmp, { readonly: true });
    try {
      expect(
        db.query("SELECT COUNT(*) AS n FROM memories").get() as { n: number },
      ).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test("an edit keeps the replaced body", () => {
    const id = capture("original");
    updateMemoryBody(tmp, id, "rewritten");
    const rows = readTrash(refs());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reason).toBe("replaced");
    expect(rows[0]?.body).toBe("original");
  });

  test("a failed edit preserves the previous undo snapshot", () => {
    const id = capture("draft");
    updateMemoryBody(tmp, id, "reviewed");
    const db = openStore(tmp);
    db.exec(`
      CREATE TRIGGER fail_edit BEFORE UPDATE OF body ON memories
      BEGIN SELECT RAISE(FAIL, 'forced edit failure'); END;
    `);
    db.close();
    expect(() => updateMemoryBody(tmp, id, "published")).toThrow(
      "forced edit failure",
    );
    const cleanup = openStore(tmp);
    cleanup.exec("DROP TRIGGER fail_edit");
    cleanup.close();
    expect(restoreFromTrash({ dir: tmp, tier: "repo" }, id).body).toBe("draft");
  });

  test("a failed delete does not replace the previous undo snapshot", () => {
    const id = capture("original draft");
    updateMemoryBody(tmp, id, "current text");
    const db = openStore(tmp);
    db.exec(
      "CREATE TRIGGER reject_delete BEFORE DELETE ON memories BEGIN SELECT RAISE(FAIL,'blocked delete'); END;",
    );
    db.close();
    expect(() => deleteMemory(tmp, id)).toThrow("blocked delete");
    expect(readTrash(refs())[0]).toMatchObject({
      reason: "replaced",
      body: "original draft",
    });
    expect(findMemory(tmp, id).row.body).toBe("current text");
    expect(readHistory(id).map((v) => v.op)).toEqual(["create", "update"]);
  });

  test("restoring a deletion preserves question state and usage", () => {
    const answer = capture("answer");
    const id = remember({
      cwd: tmp,
      kind: "question",
      body: "answered?",
      requestedTier: "repo",
      origin: "cli",
    }).id;
    const db = openStore(tmp);
    db.query(
      "UPDATE memories SET question_status='answered', answer_ref=?,supersedes=?,use_count=6,last_used_at='2025-02-01' WHERE id=?",
    ).run(answer, answer, id);
    db.close();
    const before = findMemory(tmp, id).row;
    deleteMemory(tmp, id);
    expect(restoreFromTrash(refs()[0], id)).toEqual(before);
    expect(findMemory(tmp, id).row).toEqual(before);
  });

  test("an old trash file upgrades without losing its contents", () => {
    const id = capture("legacy memory");
    deleteMemory(tmp, id);
    const db = new Database(trashPath(dbPath(tmp)));
    for (const column of [
      "use_count",
      "last_used_at",
      "question_status",
      "answer_ref",
      "supersedes",
    ]) {
      db.exec(`ALTER TABLE trash DROP COLUMN ${column}`);
    }
    db.close();
    expect(restoreFromTrash(refs()[0], id)).toMatchObject({
      body: "legacy memory",
      use_count: 0,
      question_status: null,
    });
  });

  test("a failed trash cleanup rolls back the live restore", () => {
    const id = capture("undo remains possible");
    deleteMemory(tmp, id);
    const db = new Database(trashPath(dbPath(tmp)));
    db.exec(
      "CREATE TRIGGER reject_cleanup BEFORE DELETE ON trash BEGIN SELECT RAISE(FAIL,'blocked cleanup'); END;",
    );
    db.close();
    expect(() => restoreFromTrash(refs()[0], id)).toThrow("blocked cleanup");
    expect(readTrash(refs())).toHaveLength(1);
    expect(() => findMemory(tmp, id)).toThrow("no memory");
  });

  test("restore puts it back and empties its trash slot", () => {
    const id = capture("bring me back");
    deleteMemory(tmp, id);
    const row = restoreFromTrash({ dir: tmp, tier: "repo" }, id.slice(0, 8));
    expect(row.body).toBe("bring me back");
    expect(readTrash(refs())).toHaveLength(0);
    const db = openStore(tmp, { readonly: true });
    try {
      expect(
        db.query("SELECT COUNT(*) AS n FROM memories").get() as { n: number },
      ).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  test("restoring a replaced body preserves live link endpoints and usage", () => {
    const from = capture("original linked body");
    const to = capture("linked target");
    const db = openStore(tmp);
    addLink(db, from, to);
    db.query("UPDATE memories SET use_count = 4 WHERE id = ?").run(from);
    db.close();

    updateMemoryBody(tmp, from, "edited body");
    const legacy = openStore(tmp);
    legacy.exec(`
      DROP TRIGGER memories_fts_au;
      CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, body_norm)
          VALUES ('delete', old.rowid, COALESCE(NULLIF(old.body_norm, ''), old.body));
        INSERT INTO memories_fts(rowid, body_norm)
          VALUES (new.rowid, COALESCE(NULLIF(new.body_norm, ''), new.body));
      END;
      DROP TRIGGER memories_updated_at_au;
      CREATE TRIGGER memories_updated_at_au AFTER UPDATE ON memories BEGIN
        UPDATE memories SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.id;
      END;
    `);
    legacy.close();
    restoreFromTrash({ dir: tmp, tier: "repo" }, from);
    const restored = openStore(tmp, { readonly: true });
    try {
      expect(
        restored
          .query("SELECT body, use_count FROM memories WHERE id = ?")
          .get(from),
      ).toEqual({ body: "original linked body", use_count: 4 });
      expect(restored.query("SELECT from_id, to_id FROM links").get()).toEqual({
        from_id: from,
        to_id: to,
      });
      const match = restored.query(
        "SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?",
      );
      expect(match.all("original")).toHaveLength(1);
      expect(match.all("edited")).toHaveLength(0);
      expect(schemaVersion(restored)).toBe(7);
    } finally {
      restored.close();
    }
  });

  test("purge by prefix removes only the matched trash and all of its saved versions", () => {
    const id = capture("old body");
    updateMemoryBody(tmp, id, "new body");
    deleteMemory(tmp, id);
    const unrelated = capture("unrelated body");
    deleteMemory(tmp, unrelated);
    expect(purgeFromTrash(refs(), id.slice(0, 12))).toBe(1);
    expect(readTrash(refs()).map((row) => row.id)).toEqual([unrelated]);
    expect(readHistory(id)).toEqual([]);
    expect(readHistory(unrelated).map((row) => row.body)).toEqual([
      "unrelated body",
      "unrelated body",
    ]);
  });

  test("purging a replaced body does not delete the current memory", () => {
    const id = capture("original");
    updateMemoryBody(tmp, id, "current");
    expect(purgeFromTrash(refs(), id)).toBe(1);
    expect(readTrash(refs())).toEqual([]);
    expect(readHistory(id)).toEqual([]);
    expect(findMemory(tmp, id).row.body).toBe("current");
  });

  test("ambiguous prefix across stores leaves both trash entries intact", () => {
    const repo = findMemory(tmp, capture("repo body"));
    const user = findMemory(
      tmp,
      remember({
        cwd: tmp,
        kind: "preference",
        body: "user body",
        requestedTier: "user",
        origin: "cli",
      }).id,
    );
    for (const found of [repo, user]) {
      deleteMemory(tmp, found.row.id);
      const db = new Database(trashPath(found.storeFile));
      db.query("UPDATE trash SET id=? WHERE id=?").run(
        `match-${found.ref.tier}`,
        found.row.id,
      );
      db.close();
    }
    const both: RootRef[] = [...refs(), { dir: home, tier: "user" }];
    expect(() => purgeFromTrash(both, "match-")).toThrow("ambiguous id prefix");
    expect(
      readTrash(both)
        .map((row) => row.id)
        .sort(),
    ).toEqual(["match-repo", "match-user"]);
  });

  test("ambiguous prefix across memory and raw trash leaves both intact", () => {
    const memory = findMemory(tmp, capture("memory body"));
    deleteMemory(tmp, memory.row.id);
    writeFileSync(path.join(tmp, "raw.md"), "fixture data");
    const raw = ingestFile({ cwd: tmp, userPath: "raw.md", scope: "repo" });
    deleteRawSource(tmp, raw.id);
    const db = new Database(trashPath(dbPath(tmp)));
    db.exec(
      "UPDATE trash SET id='match-memory'; UPDATE raw_trash SET id='match-raw';",
    );
    db.close();

    expect(() => purgeFromTrash(refs(), "match-")).toThrow(
      "ambiguous id prefix",
    );
    expect(readTrash(refs()).map((row) => row.id)).toEqual(["match-memory"]);
    expect(readRawTrash(refs()).map((row) => row.id)).toEqual(["match-raw"]);
  });

  test("a shared trash file cannot restore repo data into home", () => {
    const id = capture("private repo memory");
    deleteMemory(tmp, id);
    const sharedHome = path.join(tmp, ".tierkeep");
    process.env.TIERKEEP_HOME = sharedHome;
    openHomeStore(sharedHome, { create: true }).close();
    const sharedRefs: RootRef[] = [
      { dir: tmp, tier: "repo" },
      { dir: sharedHome, tier: "user" },
    ];
    expect(() => findTrashed(sharedRefs, id)).toThrow(
      "ambiguous trash ownership",
    );
    expect(() => findTrashed([sharedRefs[0]], id)).toThrow(
      "ambiguous trash ownership",
    );
    expect(() => findTrashed([sharedRefs[1]], id)).toThrow(
      "ambiguous trash ownership",
    );
    expect(() => restoreFromTrash(sharedRefs[1], id)).toThrow(
      "ambiguous trash ownership",
    );
    expect(readTrash(refs()).map((row) => row.id)).toEqual([id]);
    const db = openHomeStore(sharedHome, { readonly: true });
    try {
      expect(db.query("SELECT COUNT(*) AS n FROM memories").get()).toEqual({
        n: 0,
      });
    } finally {
      db.close();
    }
  });

  test("a shared trash file prevents deletes and edits before changing live data", () => {
    const id = capture("keep original body");
    writeFileSync(path.join(tmp, "raw.md"), "keep raw source");
    const raw = ingestFile({ cwd: tmp, userPath: "raw.md", scope: "repo" });
    const sharedHome = path.join(tmp, ".tierkeep");
    process.env.TIERKEEP_HOME = sharedHome;
    openHomeStore(sharedHome, { create: true }).close();

    expect(() => deleteMemory(tmp, id)).toThrow("ambiguous trash ownership");
    expect(() => updateMemoryBody(tmp, id, "replacement")).toThrow(
      "ambiguous trash ownership",
    );
    expect(() => deleteRawSource(tmp, raw.id)).toThrow(
      "ambiguous trash ownership",
    );
    const db = openStore(tmp, { readonly: true });
    try {
      expect(
        db.query("SELECT body FROM memories WHERE id = ?").get(id),
      ).toEqual({
        body: "keep original body",
      });
      expect(
        db.query("SELECT id FROM raw_sources WHERE id = ?").get(raw.id),
      ).toEqual({
        id: raw.id,
      });
    } finally {
      db.close();
    }
  });

  test("purge can resume after history committed but trash did not", () => {
    const id = capture("retry purge");
    deleteMemory(tmp, id);
    const db = openHomeStore(home);
    try {
      db.query("DELETE FROM memory_history WHERE memory_id = ?").run(id);
    } finally {
      db.close();
    }
    expect(purgeFromTrash(refs(), id)).toBe(1);
    expect(readTrash(refs())).toEqual([]);
    expect(readHistory(id)).toEqual([]);
  });

  test("purge rejects newer home schemas without removing trash or history", () => {
    const id = capture("keep on future schema");
    deleteMemory(tmp, id);
    const db = openHomeStore(home);
    try {
      const count = db.query("SELECT COUNT(*) AS n FROM memory_history").get();
      db.query(
        "INSERT INTO schema_migrations (version, name) VALUES (?, 'future')",
      ).run(latestSchemaVersion() + 1);
      expect(() => purgeFromTrash(refs(), id)).toThrow("newer than supported");
      expect(readTrash(refs()).map((row) => row.id)).toEqual([id]);
      expect(
        db.query("SELECT COUNT(*) AS n FROM memory_history").get(),
      ).toEqual(count);
    } finally {
      db.close();
    }
  });

  test("trash deletion rolls back when the home history delete fails", () => {
    const id = capture("keep me on failure");
    deleteMemory(tmp, id);
    const db = openHomeStore(home);
    try {
      db.exec(`CREATE TRIGGER test_block_history_delete BEFORE DELETE ON memory_history
        BEGIN SELECT RAISE(ABORT, 'test history delete blocked'); END`);
    } finally {
      db.close();
    }
    expect(() => purgeFromTrash(refs(), id)).toThrow(
      "test history delete blocked",
    );
    expect(readTrash(refs())[0]?.id).toBe(id);
    expect(readHistory(id)).toHaveLength(2);
  });
});

describe("history", () => {
  test("create, update and delete are all recorded, oldest first", () => {
    const id = capture("v1");
    updateMemoryBody(tmp, id, "v2");
    deleteMemory(tmp, id);
    const versions = readHistory(id.slice(0, 8));
    expect(versions.map((v) => v.op)).toEqual(["create", "update", "delete"]);
    expect(versions.map((v) => v.body)).toEqual(["v1", "v2", "v2"]);
  });

  test("an unknown id has no history", () => {
    expect(readHistory("nosuchid")).toEqual([]);
  });
});
