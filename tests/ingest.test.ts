import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ingestCommand } from "../src/cli/commands/ingest";
import {
  deleteRawSource,
  EXCERPT_BYTES,
  findRawSource,
  ingestFile,
  readVerifiedSource,
} from "../src/core/ingest";
import { remember } from "../src/core/remember";
import { initRoot } from "../src/core/root";
import { readRawTrash, readTrash } from "../src/core/trash";
import { normalizeText } from "../src/db/dedupe";
import {
  dbPath,
  homeDbPath,
  latestSchemaVersion,
  openHomeStore,
  openStore,
  schemaVersion,
} from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;
let home: string;
let savedHome: string | undefined;
let origCwd: string;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  origCwd = process.cwd();
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-ingest-"));
  home = path.join(tmp, "home");
  mkdirSync(home);
  process.env.TIERKEEP_HOME = home;
  initRoot(tmp);
  process.chdir(tmp);
});

afterEach(() => {
  process.chdir(origCwd);
  rmSync(tmp, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
  else process.env.TIERKEEP_HOME = savedHome;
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

function sha256Of(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function rawRows(dir: string): Record<string, unknown>[] {
  const isHome = dir === home;
  const db = isHome
    ? openHomeStore(dir, { readonly: true })
    : openStore(dir, { readonly: true });
  try {
    return db
      .query("SELECT * FROM raw_sources ORDER BY ingested_at")
      .all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

describe("ingestFile", () => {
  test("happy path: realpath stored, sha256/size/excerpt correct, FTS finds the excerpt", () => {
    const content = "hello ingest zzqtoken world\nsecond line\n";
    writeFileSync(path.join(tmp, "notes.md"), content);
    const res = ingestFile({ cwd: tmp, userPath: "notes.md", scope: "repo" });

    const real = realpathSync.native(path.join(tmp, "notes.md"));
    expect(res.path).toBe(real); // the REALPATH, never the user path
    expect(res.path).not.toBe("notes.md");
    expect(res.sha256).toBe(sha256Of(content));
    expect(res.sizeBytes).toBe(Buffer.byteLength(content));
    expect(res.excerpt).toBe(content);
    expect(res.duplicate).toBe(false);
    expect(res.tier).toBe("repo");
    expect(res.downgraded).toBe(false);
    expect(res.origin).toBe("cli");
    expect(res.id).toMatch(/^[0-9a-f-]{36}$/);

    const rows = rawRows(tmp);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: res.id,
      path: real,
      sha256: sha256Of(content),
      size_bytes: Buffer.byteLength(content),
      excerpt: content,
      excerpt_norm: normalizeText(content),
      origin: "cli",
      provenance: "{}",
    });
    // The FTS index over excerpt_norm finds the ingested content.
    const db = openStore(tmp, { readonly: true });
    try {
      const hits = db
        .query(
          "SELECT rowid FROM raw_sources_fts WHERE raw_sources_fts MATCH 'zzqtoken'",
        )
        .all();
      expect(hits).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("the excerpt is capped at 4096 bytes (decoded UTF-8), size_bytes is the full size", () => {
    const content = "x".repeat(EXCERPT_BYTES + 900);
    writeFileSync(path.join(tmp, "big.txt"), content);
    const res = ingestFile({ cwd: tmp, userPath: "big.txt", scope: "repo" });
    expect(res.sizeBytes).toBe(EXCERPT_BYTES + 900);
    expect(res.excerpt).toBe("x".repeat(EXCERPT_BYTES));
    expect(res.excerpt.length).toBe(EXCERPT_BYTES);
  });

  test("hashes every chunk without retaining the whole source", () => {
    const data = Buffer.alloc(512 * 1024 + 19, 97);
    data[data.length - 1] = 98;
    writeFileSync(path.join(tmp, "multi.md"), data);
    const result = ingestFile({ cwd: tmp, userPath: "multi.md", scope: null });
    expect(result.sizeBytes).toBe(data.length);
    expect(result.sha256).toBe(sha256Of(data));
    expect(result.excerpt).toBe("a".repeat(EXCERPT_BYTES));
  });

  test("rejects a same-size in-place rewrite between chunks", () => {
    const file = path.join(tmp, "changing.md");
    const size = 128 * 1024;
    writeFileSync(file, Buffer.alloc(size, 97));
    fs.utimesSync(file, 1, 1);
    const fd = openSync(file, constants.O_RDONLY);
    const read = fs.readSync;
    const spy = spyOn(fs, "readSync").mockImplementationOnce(
      (handle, buffer) => {
        const n = read(handle, buffer, 0, buffer.byteLength, null);
        writeFileSync(file, Buffer.alloc(size, 98));
        return n;
      },
    );
    try {
      expect(() =>
        readVerifiedSource(fd, [realpathSync.native(tmp)], file),
      ).toThrow(/source changed/);
    } finally {
      spy.mockRestore();
      closeSync(fd);
    }
  });

  test("rejects a short read even with unchanged metadata", () => {
    const file = path.join(tmp, "partial.md");
    writeFileSync(file, "two bytes or more");
    const fd = openSync(file, constants.O_RDONLY);
    try {
      fs.readSync(fd, Buffer.alloc(1), 0, 1, null);
      expect(() =>
        readVerifiedSource(fd, [realpathSync.native(tmp)], file),
      ).toThrow(/source changed/);
    } finally {
      closeSync(fd);
    }
  });

  test("Git internals and updater metadata must stay out of searchable sources", () => {
    mkdirSync(path.join(tmp, ".git"));
    for (const name of [
      ".git/config",
      ".git-credentials",
      "data.pfx",
      "private.p12",
      "install.json",
      "update-check.json",
    ]) {
      writeFileSync(path.join(tmp, name), "fixture");
      expect(() =>
        ingestFile({ cwd: tmp, userPath: name, scope: null }),
      ).toThrow(/deny-list/);
    }
    expect(rawRows(tmp)).toHaveLength(0);
  });

  test("containment: a path outside the scope root and TIERKEEP_HOME is rejected", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "tierkeep-outside-"));
    try {
      const secret = path.join(outside, "secret.txt");
      writeFileSync(secret, "top secret");
      expect(() =>
        ingestFile({ cwd: tmp, userPath: secret, scope: "repo" }),
      ).toThrow(/outside the allowed roots/);
      // A relative path that climbs out is resolved against cwd first.
      expect(() =>
        ingestFile({
          cwd: tmp,
          userPath: path.relative(tmp, secret),
          scope: "repo",
        }),
      ).toThrow(/outside the allowed roots/);
      expect(rawRows(tmp)).toHaveLength(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("escape zero-case: a symlink inside the root pointing outside is rejected", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "tierkeep-outside-"));
    try {
      const secret = path.join(outside, "passwd.txt");
      writeFileSync(secret, "root:x:0:0");
      symlinkSync(secret, path.join(tmp, "escape.md"));
      expect(() =>
        ingestFile({ cwd: tmp, userPath: "escape.md", scope: "repo" }),
      ).toThrow(/outside the allowed roots/);
      expect(rawRows(tmp)).toHaveLength(0);
      // A symlink that stays inside the root is fine and stores the realpath.
      writeFileSync(path.join(tmp, "real.md"), "inside content");
      symlinkSync(path.join(tmp, "real.md"), path.join(tmp, "alias.md"));
      const res = ingestFile({ cwd: tmp, userPath: "alias.md", scope: "repo" });
      expect(res.path).toBe(realpathSync.native(path.join(tmp, "real.md")));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("validates the opened inode if its path moves outside the root", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "tierkeep-opened-"));
    const file = path.join(tmp, "moving.md");
    writeFileSync(file, "private fixture");
    const fd = openSync(file, constants.O_RDONLY);
    try {
      renameSync(file, path.join(outside, "moving.md"));
      expect(() => readVerifiedSource(fd, [realpathSync(tmp)], file)).toThrow(
        /outside the allowed roots|cannot verify the opened file/,
      );
    } finally {
      closeSync(fd);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("deny-list: .env, .ssh contents and *credentials* are rejected at ingest", () => {
    writeFileSync(path.join(tmp, ".env"), "TOKEN=abc");
    expect(() =>
      ingestFile({ cwd: tmp, userPath: ".env", scope: "repo" }),
    ).toThrow(/deny-list/);
    expect(() =>
      ingestFile({ cwd: tmp, userPath: ".env", scope: "repo" }),
    ).toThrow(/\.env/);

    writeFileSync(path.join(tmp, ".env.local"), "TOKEN=abc");
    expect(() =>
      ingestFile({ cwd: tmp, userPath: ".env.local", scope: "repo" }),
    ).toThrow(/deny-list/);

    mkdirSync(path.join(tmp, ".ssh"));
    writeFileSync(path.join(tmp, ".ssh", "id_rsa"), "PRIVATE");
    expect(() =>
      ingestFile({ cwd: tmp, userPath: ".ssh/id_rsa", scope: "repo" }),
    ).toThrow(/deny-list/);

    mkdirSync(path.join(tmp, "creds"));
    writeFileSync(path.join(tmp, "creds", "credentials.json"), "{}");
    expect(() =>
      ingestFile({
        cwd: tmp,
        userPath: "creds/credentials.json",
        scope: "repo",
      }),
    ).toThrow(/credentials/);

    writeFileSync(path.join(tmp, "server.pem"), "PEM");
    expect(() =>
      ingestFile({ cwd: tmp, userPath: "server.pem", scope: "repo" }),
    ).toThrow(/deny-list/);

    expect(rawRows(tmp)).toHaveLength(0);
  });

  test("rejects SQLite store sidecars outside .tierkeep directories", () => {
    for (const name of [
      "home.sqlite-wal",
      "home.sqlite-shm",
      "tierkeep.sqlite-journal",
      "trash.sqlite-wal",
    ]) {
      writeFileSync(path.join(tmp, name), "private fixture");
      expect(() =>
        ingestFile({ cwd: tmp, userPath: name, scope: "repo" }),
      ).toThrow(/deny-list/);
    }
    expect(rawRows(tmp)).toHaveLength(0);
  });

  test("ingest output and errors strip terminal controls from paths", () => {
    // Windows disallows ASCII control characters in file names. C1 is legal.
    const file =
      process.platform === "win32"
        ? "unsafe\u009b31mname.md"
        : "unsafe\x1b[31mname.md";
    writeFileSync(path.join(tmp, file), "terminal fixture");
    const ok = run(["ingest", file], tmp, { TIERKEEP_HOME: home });
    expect(ok.status).toBe(0);
    expect(ok.stdout).not.toContain("\x1b");
    expect(ok.stdout).not.toContain("\u009b");
    const missing = run(["ingest", "missing\x1b[2J"], tmp, {
      TIERKEEP_HOME: home,
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).not.toContain("\x1b");
  });

  test("idempotent-ish: same realpath + sha256 returns the existing row with duplicate:true", () => {
    writeFileSync(path.join(tmp, "doc.md"), "stable content");
    const first = ingestFile({ cwd: tmp, userPath: "doc.md", scope: "repo" });
    const second = ingestFile({ cwd: tmp, userPath: "doc.md", scope: "repo" });
    expect(second.duplicate).toBe(true);
    expect(second.id).toBe(first.id);
    expect(rawRows(tmp)).toHaveLength(1);
    // Same path, changed content: a new row (the pair is path + sha256).
    writeFileSync(path.join(tmp, "doc.md"), "changed content");
    const third = ingestFile({ cwd: tmp, userPath: "doc.md", scope: "repo" });
    expect(third.duplicate).toBe(false);
    expect(third.id).not.toBe(first.id);
    expect(rawRows(tmp)).toHaveLength(2);
  });

  test("scope policy mirrors remember: user lands in home, tree without ancestor downgrades to repo", () => {
    writeFileSync(path.join(tmp, "u.md"), "repo doc");
    writeFileSync(path.join(home, "h.md"), "home doc");
    // scope=user: the allowed roots are the home (the scope root) and
    // TIERKEEP_HOME, so the file must live under home ("home/h.md" from cwd).
    const u = ingestFile({ cwd: tmp, userPath: "home/h.md", scope: "user" });
    expect(u.tier).toBe("user");
    expect(u.storeDir).toBe(home);
    expect(rawRows(home)).toHaveLength(1);
    expect(rawRows(tmp)).toHaveLength(0);

    // scope=tree with no initialized ancestor: downgraded to repo, and the
    // repo root is an allowed root, so the repo file ingests fine.
    const t = ingestFile({ cwd: tmp, userPath: "u.md", scope: "tree" });
    expect(t.downgraded).toBe(true);
    expect(t.tier).toBe("repo");
    expect(rawRows(tmp)).toHaveLength(1);

    expect(() =>
      ingestFile({ cwd: tmp, userPath: "u.md", scope: "bogus" as never }),
    ).toThrow(/invalid scope/);
  });

  test("repo ingest cannot write into a shared parent of an uninitialized Git project", () => {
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
    writeFileSync(path.join(project, "note.md"), "project source");
    expect(() =>
      ingestFile({ cwd: project, userPath: "note.md", scope: "repo" }),
    ).toThrow(/repo scope requires an initialized Tierkeep root/);
    expect(rawRows(tmp)).toHaveLength(0);
    const shared = ingestFile({
      cwd: project,
      userPath: "note.md",
      scope: "tree",
    });
    expect(shared.tier).toBe("tree");
    expect(shared.downgraded).toBe(false);
    expect(rawRows(tmp)).toHaveLength(1);
  });

  test("missing file and directories are clean errors", () => {
    expect(() =>
      ingestFile({ cwd: tmp, userPath: "nope.md", scope: "repo" }),
    ).toThrow(/no such file/);
    expect(() =>
      ingestFile({ cwd: tmp, userPath: ".", scope: "repo" }),
    ).toThrow(/not a regular file/);
  });

  test("the ingest command works in-process and prints the record", async () => {
    writeFileSync(path.join(tmp, "cmd.md"), "command content");
    const code = await ingestCommand(["cmd.md", "--scope", "repo"]);
    expect(code).toBe(0);
    expect(rawRows(tmp)).toHaveLength(1);
    await expect(ingestCommand([])).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      ingestCommand(["cmd.md", "--scope", "bogus"]),
    ).rejects.toMatchObject({
      exitCode: 2,
    });
  });
});

describe("raw sources in the trash cycle (CLI forget/trash/restore/purge)", () => {
  test("forget and restore reject prefixes shared by memories and raw sources", () => {
    writeFileSync(path.join(tmp, "ambiguous.md"), "shared prefix fixture");
    const raw = ingestFile({
      cwd: tmp,
      userPath: "ambiguous.md",
      scope: "repo",
    });
    const memory = remember({
      cwd: tmp,
      kind: "decision",
      body: "shared prefix memory",
      requestedTier: "repo",
      origin: "cli",
    });
    const memoryId = "abcd1234-0000-4000-8000-000000000001";
    const rawId = "abcd1234-0000-4000-8000-000000000002";
    const db = openStore(tmp);
    db.query("UPDATE memories SET id = ? WHERE id = ?").run(
      memoryId,
      memory.id,
    );
    db.query("UPDATE raw_sources SET id = ? WHERE id = ?").run(rawId, raw.id);
    db.close();

    const forget = run(["forget", "abcd1234"], tmp, { TIERKEEP_HOME: home });
    expect(forget.status).toBe(2);
    expect(forget.stderr).toContain("ambiguous id prefix");
    expect(findRawSource(tmp, rawId).row.id).toBe(rawId);
    expect(rawRows(tmp)).toHaveLength(1);
    expect(run(["forget", memoryId], tmp, { TIERKEEP_HOME: home }).status).toBe(
      0,
    );
    expect(run(["forget", rawId], tmp, { TIERKEEP_HOME: home }).status).toBe(0);

    const restore = run(["restore", "abcd1234"], tmp, { TIERKEEP_HOME: home });
    expect(restore.status).toBe(2);
    expect(restore.stderr).toContain("ambiguous id prefix");
    expect(readTrash([{ dir: tmp, tier: "repo" }])).toHaveLength(1);
    expect(readRawTrash([{ dir: tmp, tier: "repo" }])).toHaveLength(1);
    expect(
      run(["restore", memoryId], tmp, { TIERKEEP_HOME: home }).status,
    ).toBe(0);
    expect(run(["restore", rawId], tmp, { TIERKEEP_HOME: home }).status).toBe(
      0,
    );
  }, 30_000);

  test("full repo IDs can be forgotten when the home schema is newer", () => {
    writeFileSync(path.join(tmp, "newer-home.md"), "repo raw fixture");
    const raw = ingestFile({
      cwd: tmp,
      userPath: "newer-home.md",
      scope: "repo",
    });
    const memory = remember({
      cwd: tmp,
      kind: "decision",
      body: "repo memory fixture",
      requestedTier: "repo",
      origin: "cli",
    });
    const db = openHomeStore(home);
    db.query(
      "INSERT INTO schema_migrations (version, name) VALUES (?, 'future')",
    ).run(latestSchemaVersion() + 1);
    db.close();
    const forgetMemory = run(["forget", memory.id], tmp, {
      TIERKEEP_HOME: home,
    });
    const forgetRaw = run(["forget", raw.id], tmp, { TIERKEEP_HOME: home });
    expect(forgetMemory.status).toBe(0);
    expect(forgetRaw.status).toBe(0);
    expect(rawRows(tmp)).toHaveLength(0);
    const repo = openStore(tmp, { readonly: true });
    try {
      expect(repo.query("SELECT COUNT(*) AS n FROM memories").get()).toEqual({
        n: 0,
      });
    } finally {
      repo.close();
    }
  });

  test("forget moves a raw source to raw_trash; restore puts it back; purge removes it", () => {
    writeFileSync(path.join(tmp, "note.md"), "trash me zzqtrash");
    const res = ingestFile({ cwd: tmp, userPath: "note.md", scope: "repo" });
    const prefix = res.id.slice(0, 8);
    const refs = [{ dir: tmp, tier: "repo" as const }];

    // forget <raw-source-prefix> works through the registered CLI verb.
    const f = run(["forget", prefix], tmp, { TIERKEEP_HOME: home });
    expect(f.status).toBe(0);
    expect(f.stdout).toContain("raw source");
    expect(f.stdout).toContain(res.id);
    expect(rawRows(tmp)).toHaveLength(0);
    const trashed = readRawTrash(refs);
    expect(trashed).toHaveLength(1);
    expect(trashed[0]).toMatchObject({
      id: res.id,
      path: realpathSync.native(path.join(tmp, "note.md")),
      sha256: res.sha256,
      reason: "deleted",
    });
    // The live store is clean, so no read path can surface it.
    expect(() => findRawSource(tmp, res.id)).toThrow(/no raw source/);

    // trash list shows it (human-only surface).
    const t = run(["trash"], tmp, { TIERKEEP_HOME: home });
    expect(t.status).toBe(0);
    expect(t.stdout).toContain("note.md");
    const tj = run(["trash", "--json"], tmp, { TIERKEEP_HOME: home });
    expect(tj.status).toBe(0);
    const parsed = JSON.parse(tj.stdout) as {
      memories: unknown[];
      raw_sources: { id: string }[];
    };
    expect(parsed.raw_sources.map((r) => r.id)).toContain(res.id);

    // restore re-inserts into raw_sources.
    const r = run(["restore", prefix], tmp, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("raw source");
    expect(rawRows(tmp)).toHaveLength(1);
    expect(readRawTrash(refs)).toHaveLength(0);
    expect(findRawSource(tmp, prefix).row.id).toBe(res.id);

    // forget again, then purge is permanent.
    expect(run(["forget", prefix], tmp, { TIERKEEP_HOME: home }).status).toBe(
      0,
    );
    expect(readRawTrash(refs)).toHaveLength(1);
    expect(run(["purge", prefix], tmp, { TIERKEEP_HOME: home }).status).toBe(2); // refuses without --yes
    const p = run(["purge", prefix, "--yes"], tmp, { TIERKEEP_HOME: home });
    expect(p.status).toBe(0);
    expect(readRawTrash(refs)).toHaveLength(0);
    expect(rawRows(tmp)).toHaveLength(0);
  }, 30_000);

  test("forget still works for memories and deleteRawSource deletes from the owning store", () => {
    writeFileSync(path.join(tmp, "m.md"), "raw for core delete");
    const raw = ingestFile({ cwd: tmp, userPath: "m.md", scope: "repo" });
    const memId = remember({
      cwd: tmp,
      kind: "decision",
      body: "a memory to forget",
      requestedTier: "repo",
      origin: "cli",
    }).id;

    const gone = deleteRawSource(tmp, raw.id.slice(0, 8));
    expect(gone.row.id).toBe(raw.id);
    expect(rawRows(tmp)).toHaveLength(0);
    expect(readRawTrash([{ dir: tmp, tier: "repo" }])).toHaveLength(1);

    // The memory path is untouched by the raw delete.
    const f = run(["forget", memId.slice(0, 8)], tmp, { TIERKEEP_HOME: home });
    expect(f.status).toBe(0);
    expect(f.stdout).toContain(`forgot ${memId}`);
    expect(readTrash([{ dir: tmp, tier: "repo" }])).toHaveLength(1);
    // Raw trash and memory trash are separate tables in the same file.
    expect(readRawTrash([{ dir: tmp, tier: "repo" }])).toHaveLength(1);
  });

  test("unknown id to forget is loud across both tables", () => {
    const f = run(["forget", "no-such-id"], tmp, { TIERKEEP_HOME: home });
    expect(f.status).toBe(1);
    expect(f.stderr).toContain("no raw source no-such-id");
  });
});

describe("schema version", () => {
  test("a fresh store is at the latest version (006 + 007 applied)", () => {
    const db = openStore(tmp);
    try {
      expect(latestSchemaVersion()).toBe(7);
      expect(schemaVersion(db)).toBe(7);
      expect(dbPath(tmp)).toContain("tierkeep.sqlite");
      expect(homeDbPath(home)).toContain("home.sqlite");
    } finally {
      db.close();
    }
  });
});
