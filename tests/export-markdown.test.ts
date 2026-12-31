import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import {
  assertSafeOutDir,
  prepareOutDir,
  realpathOfMaybeMissing,
  safeWriteFile,
} from "../src/cli/commands/export";
import { TierkeepError } from "../src/core/errors";
import { writeGlobalConfig } from "../src/core/globalConfig";
import { initRoot } from "../src/core/root";
import { normalizeText } from "../src/db/dedupe";
import { openHomeStore, openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-export-md-"));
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

// Full-uuid-shaped ids: export filenames must be the FULL id, never a prefix.
const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_RAW = "33333333-3333-4333-8333-333333333333";
const ID_RAW_FENCE = "44444444-4444-4444-8444-444444444444";
const LINK_ID = "55555555-5555-4555-8555-555555555555";

// Hostile provenance: newline, quotes, wikilink syntax and an ANSI escape —
// JSON.stringify must keep it a single-line valid YAML flow scalar.
const HOSTILE = {
  note: 'line1\nline2 "quoted" [[wikilink]] \x1b[31mred',
  n: 7,
};
const BODY_A =
  "ship it \x1b[31mraw\x1b[0m and see [[22222222-2222-4222-8222-222222222222]]";

interface Fixture {
  tree: string;
  repo: string;
  home: string;
  rawPath: string;
  rawSha: string;
  fenceSha: string;
}

function fixture(): Fixture {
  const tree = tmp;
  const repo = path.join(tmp, "proj");
  const home = path.join(tmp, "home");
  mkdirSync(home);
  initRoot(tree);
  initRoot(repo);
  writeGlobalConfig(home, { decayHalfLifeDays: 30, usageTracking: true });

  const rawFile = path.join(repo, "notes.md");
  const rawContent = "# ingested notes\nespresso machine manual text";
  writeFileSync(rawFile, rawContent, "utf8");
  const rawPath = rawFile; // realpath'd below
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const rawSha = createHash("sha256").update(rawContent).digest("hex");
  const fenceContent = "excerpt with a fence ```js inside\nmore text";
  const fenceSha = createHash("sha256").update(fenceContent).digest("hex");

  const db = openStore(repo, { create: true });
  insertMemory(db, ID_A, "decision", BODY_A, {
    provenance: JSON.stringify(HOSTILE),
    sources: JSON.stringify(["conv-42#L10"]),
    requestedTier: "repo",
  });
  insertMemory(db, ID_B, "question", "which cache do we use", {
    questionStatus: "open",
  });
  db.query(
    "INSERT INTO links (id, from_id, to_id, type, created_at, provenance) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(LINK_ID, ID_A, ID_B, "see_also", "2026-01-01T00:00:00Z", "{}");
  insertRaw(db, ID_RAW, rawPath, rawSha, rawContent, "2026-01-02T00:00:00Z");
  insertRaw(
    db,
    ID_RAW_FENCE,
    path.join(repo, "fence.md"),
    fenceSha,
    fenceContent,
    "2026-01-03T00:00:00Z",
  );
  db.close();

  // History lives in the home store; the body carries an escape that log.md
  // must sanitize.
  const hdb = openHomeStore(home, { create: true });
  hdb
    .query(
      `INSERT INTO memory_history (memory_id, repo, tier, op, body, body_norm, kind, requested_tier, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ID_A,
      repo,
      "repo",
      "create",
      "first body \x1b]52;c;evil\x07 version",
      normalizeText("first body version"),
      "decision",
      null,
      "2026-01-01T00:00:00Z",
    );
  hdb.close();
  return { tree, repo, home, rawPath, rawSha, fenceSha };
}

function insertMemory(
  db: Database,
  id: string,
  kind: string,
  body: string,
  opts: {
    provenance?: string;
    sources?: string;
    questionStatus?: string | null;
    requestedTier?: string | null;
  } = {},
): void {
  db.query(
    `INSERT INTO memories (id, kind, body, review_state, origin, provenance,
       question_status, answer_ref, supersedes, requested_tier, sources,
       created_at, updated_at, last_used_at, use_count)
     VALUES (?, ?, ?, 'candidate', 'cli', ?, ?, NULL, NULL, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, 0)`,
  ).run(
    id,
    kind,
    body,
    opts.provenance ?? "{}",
    opts.questionStatus ?? null,
    opts.requestedTier ?? null,
    opts.sources ?? "[]",
  );
}

function insertRaw(
  db: Database,
  id: string,
  filePath: string,
  sha256: string,
  excerpt: string,
  ingestedAt: string,
): void {
  db.query(
    `INSERT INTO raw_sources (id, path, sha256, size_bytes, excerpt, excerpt_norm, ingested_at, origin, provenance)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'cli', '{}')`,
  ).run(
    id,
    filePath,
    sha256,
    excerpt.length,
    excerpt,
    normalizeText(excerpt),
    ingestedAt,
  );
}

function readOut(repo: string, ...rel: string[]): string {
  return readFileSync(path.join(repo, "out", ...rel), "utf8");
}

describe("export --markdown happy path", () => {
  test("--since compares memory and raw-source timestamps as instants", () => {
    const { repo, home } = fixture();
    const db = openStore(repo);
    db.query("UPDATE memories SET created_at = ? WHERE id = ?").run(
      "2026-01-02T00:00:00.500Z",
      ID_A,
    );
    db.query("UPDATE raw_sources SET ingested_at = ? WHERE id = ?").run(
      "2026-01-02T00:00:00.500Z",
      ID_RAW,
    );
    db.close();
    for (const [index, cutoff] of [
      "2026-01-02T00:00:00Z",
      "2026-01-01T19:00:00-05:00",
    ].entries()) {
      const out = `since-${index}`;
      const result = run(
        ["export", "--markdown", "--out", out, "--since", cutoff],
        repo,
        { TIERKEEP_HOME: home },
      );
      expect(result.status).toBe(0);
      expect(existsSync(path.join(repo, out, `${ID_A}.md`))).toBe(true);
      expect(existsSync(path.join(repo, out, `${ID_B}.md`))).toBe(false);
      expect(existsSync(path.join(repo, out, "raw", `${ID_RAW}.md`))).toBe(
        true,
      );
    }
  });

  test("writes body pages, raw pages, index.md and log.md with full-uuid filenames", () => {
    const { repo, home } = fixture();
    const r = run(["export", "--markdown", "--out", "out"], repo, {
      TIERKEEP_HOME: home,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");

    const files = readdirSync(path.join(repo, "out")).sort();
    // FULL uuid filenames — never a short-id prefix.
    expect(files).toContain(`${ID_A}.md`);
    expect(files).toContain(`${ID_B}.md`);
    expect(files).toContain("index.md");
    expect(files).toContain("log.md");
    expect(files).toContain("raw");
    expect(files).not.toContain(`${ID_A.slice(0, 8)}.md`);
    expect(readdirSync(path.join(repo, "out", "raw")).sort()).toEqual([
      `${ID_RAW}.md`,
      `${ID_RAW_FENCE}.md`,
    ]);

    // Body page: JSON.stringify'd frontmatter, verbatim body, ## Links wikilinks.
    const pageA = readOut(repo, `${ID_A}.md`);
    expect(pageA.startsWith("---\n")).toBe(true);
    expect(pageA).toContain(`id: ${JSON.stringify(ID_A)}`);
    expect(pageA).toContain(`kind: "decision"`);
    expect(pageA).toContain(`tier: "repo"`);
    expect(pageA).toContain(`requested_tier: "repo"`);
    expect(pageA).toContain(`sources: ["conv-42#L10"]`);
    // Hostile provenance: exactly one frontmatter line, the JSON.stringify form.
    const provLines = pageA
      .split("\n")
      .filter((l) => l.startsWith("provenance: "));
    expect(provLines).toEqual([`provenance: ${JSON.stringify(HOSTILE)}`]);
    // Body verbatim: the ANSI escape and the [[...]] survive in the body page
    // (canonical content — the stance is documented in export.ts).
    expect(pageA).toContain(BODY_A);
    expect(pageA).toContain("## Links");
    expect(pageA).toContain(`- [[${ID_B}]] see_also`);
    const pageB = readOut(repo, `${ID_B}.md`);
    expect(pageB).toContain(`- [[${ID_A}]] see_also (inbound)`);

    // Raw pages: path/sha256/size frontmatter + fenced excerpt; ~~~~ when the
    // excerpt itself contains a ``` fence.
    const { rawPath, rawSha } = fixture2paths(repo);
    const rawPage = readOut(repo, "raw", `${ID_RAW}.md`);
    expect(rawPage).toContain(`path: ${JSON.stringify(rawPath)}`);
    expect(rawPage).toContain(`sha256: ${JSON.stringify(rawSha)}`);
    expect(rawPage).toMatch(/^size: \d+$/m);
    expect(rawPage).toContain(
      "```\n# ingested notes\nespresso machine manual text\n```",
    );
    const fencePage = readOut(repo, "raw", `${ID_RAW_FENCE}.md`);
    expect(fencePage).toContain(
      "~~~~\nexcerpt with a fence ```js inside\nmore text\n~~~~",
    );

    // index.md: MOC grouped tier then kind, [[uuid]] links, sanitized excerpts.
    const index = readOut(repo, "index.md");
    expect(index).toContain("## repo");
    expect(index).toContain("### decision");
    expect(index).toContain(`- [[${ID_A}]] —`);
    expect(index).toContain("## raw sources");
    expect(index).toContain(`[[raw/${ID_RAW}]]`);
    // The body's ANSI escape must NOT leak into the sanitized index excerpt.
    expect(index).not.toContain("\x1b");
    expect(index).toContain("ship it raw and see");

    // log.md: rendered from memory_history, bodies sanitized (OSC 52 stripped).
    const log = readOut(repo, "log.md");
    expect(log).toContain(`## ${ID_A}`);
    expect(log).toContain("create");
    expect(log).toContain("first body");
    expect(log).toContain("version");
    expect(log).not.toContain("\x1b");
  }, 30_000);
});

// The fixture returns realpath-sensitive paths; recompute them from repo.
function fixture2paths(repo: string): { rawPath: string; rawSha: string } {
  const rawPath = path.join(repo, "notes.md");
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const rawSha = createHash("sha256")
    .update(readFileSync(rawPath, "utf8"))
    .digest("hex");
  return { rawPath, rawSha };
}

describe("export --markdown security guards", () => {
  test("exports only history belonging to exported memories and honors --no-home", () => {
    const { repo, home } = fixture();
    const db = openHomeStore(home);
    const insert = db.query(
      `INSERT INTO memory_history (memory_id, repo, tier, op, body, body_norm, kind, recorded_at)
       VALUES (?, ?, 'repo', 'create', ?, ?, 'fact', '2026-01-01T00:00:00Z')`,
    );
    const otherRepo = path.join(tmp, "other-project");
    insert.run(
      ID_A,
      otherRepo,
      "same id other project",
      "same id other project",
    );
    insert.run(
      "99999999-9999-4999-8999-999999999999",
      otherRepo,
      "unrelated project history",
      "unrelated project history",
    );
    db.close();

    const scoped = run(
      ["export", "--markdown", "--out", "scoped", "--tier", "repo"],
      repo,
      { TIERKEEP_HOME: home },
    );
    expect(scoped.status).toBe(0);
    const log = readFileSync(path.join(repo, "scoped", "log.md"), "utf8");
    expect(log).toContain("first body");
    expect(log).not.toContain("same id other project");
    expect(log).not.toContain("unrelated project history");

    const noHome = run(
      ["export", "--markdown", "--out", "no-home", "--no-home"],
      repo,
      { TIERKEEP_HOME: home },
    );
    expect(noHome.status).toBe(0);
    const noHomeLog = readFileSync(
      path.join(repo, "no-home", "log.md"),
      "utf8",
    );
    expect(noHomeLog).toContain("History omitted");
    expect(noHomeLog).not.toContain("first body");
  }, 30_000);

  test("refuses to write into ~/wiki (HOME mocked to a fake home) — and creates nothing there", () => {
    const { repo, home } = fixture();
    const fakeHome = path.join(tmp, "fakehome");
    const fakeVault = path.join(tmp, "fakevault");
    mkdirSync(fakeHome);
    mkdirSync(fakeVault);
    symlinkSync(fakeVault, path.join(fakeHome, "wiki"));
    const env = { TIERKEEP_HOME: home, HOME: fakeHome, USERPROFILE: fakeHome };

    const direct = run(
      ["export", "--markdown", "--out", path.join(fakeHome, "wiki")],
      repo,
      env,
    );
    expect(direct.status).toBe(1);
    expect(direct.stderr).toContain("wiki");
    // Nothing was created inside the vault.
    expect(readdirSync(path.join(fakeHome, "wiki"))).toEqual([]);

    const sub = run(
      ["export", "--markdown", "--out", path.join(fakeHome, "wiki", "sub")],
      repo,
      env,
    );
    expect(sub.status).toBe(1);
    expect(sub.stderr).toContain("wiki");
    expect(existsSync(path.join(fakeHome, "wiki", "sub"))).toBe(false);
  });

  test("refuses a DIR under any .tierkeep dir — via a symlink too (realpath both sides)", () => {
    const { repo, home } = fixture();
    const inside = path.join(repo, ".tierkeep", "exp");
    mkdirSync(inside, { recursive: true });
    const r = run(["export", "--markdown", "--out", inside], repo, {
      TIERKEEP_HOME: home,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".tierkeep");
    expect(readdirSync(inside)).toEqual([]);

    // A symlink pointing under .tierkeep resolves through realpath → refused.
    const link = path.join(tmp, "link-out");
    symlinkSync(inside, link);
    const r2 = run(["export", "--markdown", "--out", link], repo, {
      TIERKEEP_HOME: home,
    });
    expect(r2.status).toBe(1);
    expect(r2.stderr).toContain(".tierkeep");
  });

  test("refuses a non-empty DIR", () => {
    const { repo, home } = fixture();
    mkdirSync(path.join(repo, "out"));
    writeFileSync(path.join(repo, "out", "keep.txt"), "x", "utf8");
    const r = run(["export", "--markdown", "--out", "out"], repo, {
      TIERKEEP_HOME: home,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not empty");
    expect(existsSync(path.join(repo, "out", "keep.txt"))).toBe(true);
  });

  test("safeWriteFile refuses a symlink target (per-file lstat guard)", () => {
    const { repo } = fixture();
    const dir = prepareOutDir("out", repo);
    const victim = path.join(dir, `${ID_A}.md`);
    symlinkSync("/etc/passwd", victim);
    expect(() => safeWriteFile(dir, `${ID_A}.md`, "content")).toThrow(
      TierkeepError,
    );
    try {
      safeWriteFile(dir, `${ID_A}.md`, "content");
    } catch (e) {
      expect((e as TierkeepError).message).toContain("symlink");
    }
    // A normal file in an empty dir writes fine.
    safeWriteFile(dir, "index.md", "# hi\n");
    expect(readFileSync(path.join(dir, "index.md"), "utf8")).toBe("# hi\n");
  });

  test("assertSafeOutDir guards realpath(~/wiki) and .tierkeep segments in-process", () => {
    // The guard accepts resolved paths, including when ~/wiki is a symlink.
    const wiki = realpathOfMaybeMissing(path.join(os.homedir(), "wiki"));
    expect(() => assertSafeOutDir(wiki)).toThrow(/wiki/);
    expect(() => assertSafeOutDir(path.join(wiki, "sub"))).toThrow(/wiki/);
    expect(() => assertSafeOutDir(path.join(tmp, ".tierkeep", "x"))).toThrow(
      /\.tierkeep/,
    );
    expect(() =>
      assertSafeOutDir(realpathOfMaybeMissing(path.join(tmp, "fresh", "dir"))),
    ).not.toThrow();
  });

  test("prepareOutDir refuses a .tierkeep target before creating anything", () => {
    const { repo } = fixture();
    const target = path.join(repo, ".tierkeep", "fresh-exp");
    expect(() => prepareOutDir(target, repo)).toThrow(/\.tierkeep/);
    expect(existsSync(target)).toBe(false); // guard ran before any mkdir
  });

  test("refuses a missing subtree under a linked store before mkdir", () => {
    const store = path.join(tmp, ".tierkeep");
    mkdirSync(store);
    const alias = path.join(tmp, "alias");
    symlinkSync(store, alias, "junction");
    expect(() => prepareOutDir(path.join(alias, "new", "out"), tmp)).toThrow(
      /\.tierkeep/,
    );
    expect(readdirSync(store)).toEqual([]);
  });

  test.skipIf(process.platform !== "win32")(
    "refuses an 8.3 store alias before mkdir when short names are enabled",
    () => {
      const store = path.join(tmp, ".tierkeep");
      mkdirSync(store);
      const result = spawnSync(
        "cmd.exe",
        ["/d", "/c", "for %I in (.tierkeep) do @echo %~snxI"],
        { cwd: tmp, encoding: "utf8" },
      );
      expect(result.status).toBe(0);
      const alias = result.stdout.trim();
      expect(alias).not.toBe("");
      if (alias.toLowerCase() === ".tierkeep") return;
      expect(existsSync(path.join(tmp, alias))).toBe(true);
      expect(() => prepareOutDir(path.join(alias, "new", "out"), tmp)).toThrow(
        /\.tierkeep/,
      );
      expect(readdirSync(store)).toEqual([]);
    },
  );

  test("usage errors: --markdown needs --out; --jsonl and --markdown are exclusive", () => {
    const { repo, home } = fixture();
    const noOut = run(["export", "--markdown"], repo, { TIERKEEP_HOME: home });
    expect(noOut.status).toBe(2);
    expect(noOut.stderr).toContain("--out");
    const both = run(
      ["export", "--markdown", "--out", "out", "--jsonl"],
      repo,
      { TIERKEEP_HOME: home },
    );
    expect(both.status).toBe(2);
    expect(both.stderr).toContain("choose one");
    // The pinned v0.1 usage error still names --jsonl first.
    const bare = run(["export"], repo, { TIERKEEP_HOME: home });
    expect(bare.status).toBe(2);
    expect(bare.stderr).toContain("usage: tierkeep export --jsonl");
  });

  test("--jsonl output is unchanged", () => {
    const { repo, home } = fixture();
    const r = run(["export", "--jsonl"], repo, { TIERKEEP_HOME: home });
    expect(r.status).toBe(0);
    const lines = r.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((m) => m.id).sort()).toEqual([ID_A, ID_B].sort());
    expect(lines.every((m) => typeof m.tier === "string")).toBe(true);
  });
});
