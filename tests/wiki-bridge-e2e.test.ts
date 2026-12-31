import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { linkCommand } from "../src/cli/commands/link";
import { TierkeepError } from "../src/core/errors";
import { buildGraph, GRAPH_NODE_CAP } from "../src/core/graph";
import { initRoot } from "../src/core/root";
import { openStore } from "../src/db/store";

const CLI = path.resolve(import.meta.dir, "..", "src", "cli", "index.ts");

let tmp: string;
let home: string;
let savedHome: string | undefined;
let origCwd: string;

beforeEach(() => {
  savedHome = process.env.TIERKEEP_HOME;
  origCwd = process.cwd();
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-wikibridge-"));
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

/** `tierkeep remember decision <body>` via the spawned CLI; returns the id. */
function rememberCli(body: string): string {
  const r = run(["remember", "decision", body], tmp, { TIERKEEP_HOME: home });
  expect(r.status).toBe(0);
  const m = /^id: (.+)$/m.exec(r.stdout);
  expect(m).not.toBeNull();
  return m?.[1] as string;
}

function seedMemory(id: string, body: string): void {
  const db = openStore(tmp, { create: true });
  try {
    db.query(
      `INSERT INTO memories (id, kind, body, review_state, origin, provenance,
         question_status, answer_ref, supersedes, requested_tier, sources,
         created_at, updated_at, last_used_at, use_count)
       VALUES (?, 'decision', ?, 'candidate', 'cli', '{}', NULL, NULL, NULL, NULL, '[]',
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, 0)`,
    ).run(id, body);
  } finally {
    db.close();
  }
}

function seedLink(
  id: string,
  fromId: string | null,
  toId: string | null,
): void {
  const db = openStore(tmp, { create: true });
  try {
    db.query(
      "INSERT INTO links (id, from_id, to_id, type, created_at, provenance) VALUES (?, ?, ?, 'see_also', '2026-01-01T00:00:00Z', '{}')",
    ).run(id, fromId, toId);
  } finally {
    db.close();
  }
}

interface LinkRowDb {
  id: string;
  from_id: string | null;
  to_id: string | null;
}

function linkRows(): LinkRowDb[] {
  const db = openStore(tmp, { readonly: true });
  try {
    return db
      .query("SELECT id, from_id, to_id FROM links ORDER BY id ASC")
      .all() as LinkRowDb[];
  } finally {
    db.close();
  }
}

function rawCount(): number {
  const db = openStore(tmp, { readonly: true });
  try {
    return (
      db.query("SELECT COUNT(*) AS n FROM raw_sources").get() as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

describe("graph: stored link edges (wiki-bridge read path)", () => {
  test("buildGraph emits 'link' edges and skips NULL and capped-out endpoints", () => {
    // Token-disjoint bodies so no near-dup/related edges compete for the
    // edge cap; fillers push the node count past GRAPH_NODE_CAP so some ids
    // are capped out (present = first GRAPH_NODE_CAP by id ASC at equal age).
    const db = openStore(tmp, { create: true });
    const insert = db.query(
      `INSERT INTO memories (id, kind, body, review_state, origin, provenance,
         question_status, answer_ref, supersedes, requested_tier, sources,
         created_at, updated_at, last_used_at, use_count)
       VALUES (?, 'fact', ?, 'candidate', 'cli', '{}', NULL, NULL, NULL, NULL, '[]',
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, 0)`,
    );
    insert.run("m-a", "alphaqq");
    insert.run("m-b", "betaqq");
    for (let i = 0; i < GRAPH_NODE_CAP; i++) {
      insert.run(`z-${String(i).padStart(4, "0")}`, `zqx${i}w`);
    }
    db.close();
    // capped out: z-0398, z-0399 (ids past the first GRAPH_NODE_CAP at equal age)
    const cappedOut = `z-${String(GRAPH_NODE_CAP - 1).padStart(4, "0")}`;
    seedLink("link-1", "m-a", "m-b"); // both present -> edge
    seedLink("link-2", "m-a", null); // NULL endpoint (FK ON DELETE SET NULL) -> skipped
    seedLink("link-3", "m-a", cappedOut); // capped-out endpoint -> skipped

    const { nodes, edges } = buildGraph(tmp);
    expect(nodes).toHaveLength(GRAPH_NODE_CAP);
    const linkEdges = edges.filter((e) => e.type === "link");
    expect(linkEdges).toEqual([{ source: "m-a", target: "m-b", type: "link" }]);
    expect(edges).toHaveLength(1); // no other edge type survived the caps
  });
});

describe("show: link rendering around a real forget", () => {
  test("links out/in render as wikilinks; after forget the dangling endpoint is skipped, never '[[null]]'", () => {
    const a = rememberCli("alpha memory e2e zzqone");
    const b = rememberCli("beta memory e2e zzqtwo");
    const l = run(["link", a, b], tmp, { TIERKEEP_HOME: home });
    expect(l.status).toBe(0);

    const showA = run(["show", a], tmp, { TIERKEEP_HOME: home });
    expect(showA.status).toBe(0);
    expect(showA.stdout).toContain(`links out: [[${b}]] see_also`);
    const showB = run(["show", b], tmp, { TIERKEEP_HOME: home });
    expect(showB.status).toBe(0);
    expect(showB.stdout).toContain(`links in: [[${a}]] see_also`);

    // Real forget with FK ON: links.to_id goes NULL (006 ON DELETE SET NULL).
    const f = run(["forget", b], tmp, { TIERKEEP_HOME: home });
    expect(f.status).toBe(0);
    const rows = linkRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].from_id).toBe(a);
    expect(rows[0].to_id).toBeNull();

    const showA2 = run(["show", a], tmp, { TIERKEEP_HOME: home });
    expect(showA2.status).toBe(0);
    expect(showA2.stdout).not.toContain("[[null]]");
    expect(showA2.stdout).toContain("links out: none");
  });
});

describe("e2e via spawned CLI: link -> forget (FK ON) -> lint -> unlink -> ambiguous prefix", () => {
  test("full lifecycle: NULL endpoint in sqlite, lint exit 1 with dangling error, unlink by prefix, ambiguous 4-char prefix exit 2", () => {
    const a = rememberCli("first memory lifecycle zzqa");
    const b = rememberCli("second memory lifecycle zzqb");
    const l = run(["link", a, b], tmp, { TIERKEEP_HOME: home });
    expect(l.status).toBe(0);
    expect(linkRows()).toHaveLength(1);
    const linkId = linkRows()[0].id;

    const f = run(["forget", b], tmp, { TIERKEEP_HOME: home });
    expect(f.status).toBe(0);
    const row = linkRows()[0];
    expect(row.from_id).toBe(a);
    expect(row.to_id).toBeNull(); // FK ON DELETE SET NULL in sqlite

    // lint exits 1 with the dangling-link error; the detail annotates ONLY the
    // actually-dangling (NULL) endpoint — the valid from_id stays a plain id.
    const lint = run(["lint", "--json"], tmp, { TIERKEEP_HOME: home });
    expect(lint.status).toBe(1);
    const parsed = JSON.parse(lint.stdout) as {
      issues: { severity: string; check: string; id: string; detail: string }[];
      counts: { error: number };
    };
    expect(parsed.counts.error).toBe(1);
    const dangling = parsed.issues.filter((i) => i.check === "dangling-link");
    expect(dangling).toHaveLength(1);
    expect(dangling[0].severity).toBe("error");
    expect(dangling[0].id).toBe(linkId);
    expect(dangling[0].detail).toContain(`from_id=${a}`);
    expect(dangling[0].detail).toContain("to_id=NULL (deleted)");
    expect(dangling[0].detail).not.toContain(`${a} (no such memory)`);

    // unlink by id prefix works.
    const u = run(["unlink", linkId.slice(0, 8)], tmp, { TIERKEEP_HOME: home });
    expect(u.status).toBe(0);
    expect(linkRows()).toHaveLength(0);

    // Ambiguous 4-char prefix in the shared store: exit 2, no silent pick.
    seedMemory("aaaa1111-0000-4000-8000-000000000001", "ambiguous one zzqc");
    seedMemory("aaaa2222-0000-4000-8000-000000000002", "ambiguous two zzqd");
    seedMemory("bbbb3333-0000-4000-8000-000000000003", "link target zzqe");
    const amb = run(
      ["link", "aaaa", "bbbb3333-0000-4000-8000-000000000003"],
      tmp,
      { TIERKEEP_HOME: home },
    );
    expect(amb.status).toBe(2);
    expect(amb.stderr).toContain("ambiguous id prefix 'aaaa'");
    expect(linkRows()).toHaveLength(0); // nothing was written
  });

  test("linkCommand in-process: ambiguous prefix in the shared store rejects with exit 2", async () => {
    seedMemory("cccc1111-0000-4000-8000-000000000001", "ambiguous one zzqf");
    seedMemory("cccc2222-0000-4000-8000-000000000002", "ambiguous two zzqg");
    seedMemory("dddd3333-0000-4000-8000-000000000003", "link target zzqh");
    let caught: TierkeepError | null = null;
    try {
      await linkCommand(["cccc", "dddd3333-0000-4000-8000-000000000003"]);
    } catch (e) {
      caught = e as TierkeepError;
    }
    expect(caught).toBeInstanceOf(TierkeepError);
    expect(caught?.exitCode).toBe(2);
    expect(caught?.message).toContain("ambiguous id prefix 'cccc'");
    expect(linkRows()).toHaveLength(0);
  });
});

describe("ingest refusals (spawned CLI): vault, stores, sensitive names, hardlinks", () => {
  test("each refusal exits non-zero and stores nothing; a normal file still ingests", () => {
    // HOME=tmp makes ~/wiki = tmp/wiki, INSIDE the allowed root — so the
    // containment check passes and the ~/wiki lock itself is what must refuse
    // (os.homedir() respects $HOME on macOS/Linux).
    mkdirSync(path.join(tmp, "wiki"));
    writeFileSync(path.join(tmp, "wiki", "secret.md"), "vault secret");
    mkdirSync(path.join(tmp, ".kube"));
    writeFileSync(path.join(tmp, ".kube", "config"), "kubeconfig");
    mkdirSync(path.join(tmp, ".config", "gh"), { recursive: true });
    writeFileSync(path.join(tmp, ".config", "gh", "hosts.yml"), "gh hosts");
    const env = { TIERKEEP_HOME: home, HOME: tmp, USERPROFILE: tmp };

    const cases: { rel: string; write?: string; match: RegExp }[] = [
      { rel: "wiki/secret.md", match: /wiki/ }, // ~/wiki lock
      { rel: ".tierkeep/tierkeep.sqlite", match: /\.tierkeep/ }, // the store itself
      { rel: "trash.sqlite", write: "trash db copy", match: /trash\.sqlite/ },
      { rel: "home.sqlite", write: "home db copy", match: /home\.sqlite/ },
      { rel: ".netrc", write: "machine x login y", match: /\.netrc/ },
      { rel: ".envrc.local", write: "export X=1", match: /\.envrc/ },
      { rel: ".npmrc", write: "//registry/:_authToken=x", match: /\.npmrc/ },
      { rel: ".pypirc", write: "[pypi]", match: /\.pypirc/ },
      { rel: "id_dsa", write: "PRIVATE KEY", match: /id_/ },
      { rel: "id_ed25519.old", write: "OLD KEY", match: /deny-list/ },
      { rel: "server.pem", write: "PEM", match: /\.pem/ },
      { rel: "tls.key", write: "KEY", match: /\.key/ },
      { rel: "backup.bak", write: "BAK", match: /\.bak/ },
      { rel: ".kube/config", match: /\.kube/ },
      { rel: ".config/gh/hosts.yml", match: /\.config\/gh/ },
    ];
    for (const c of cases) {
      if (c.write !== undefined) writeFileSync(path.join(tmp, c.rel), c.write);
      const r = run(["ingest", c.rel], tmp, env);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(c.match);
      expect(rawCount()).toBe(0); // nothing stored
    }

    // Hardlink bypass: nlink > 1 on the real target is refused.
    writeFileSync(path.join(tmp, "orig.txt"), "shared inode content");
    linkSync(path.join(tmp, "orig.txt"), path.join(tmp, "alias.txt"));
    const h = run(["ingest", "alias.txt"], tmp, env);
    expect(h.status).not.toBe(0);
    expect(h.stderr).toContain("nlink");
    expect(rawCount()).toBe(0);

    // Positive control: a normal file still ingests.
    writeFileSync(path.join(tmp, "ok.md"), "perfectly fine content");
    const ok = run(["ingest", "ok.md"], tmp, env);
    expect(ok.status).toBe(0);
    expect(rawCount()).toBe(1);
  }, 30_000);
});

describe("export --markdown write guards", () => {
  test("first run writes the out dir; a rerun into the now-non-empty dir refuses", () => {
    rememberCli("export target zzqi");
    const env = { TIERKEEP_HOME: home };
    const out = path.join(tmp, "out");
    const first = run(["export", "--markdown", "--out", "out"], tmp, env);
    expect(first.status).toBe(0);
    expect(readdirSync(out).length).toBeGreaterThan(0);

    // The dir is no longer empty: the rerun is refused before any write
    // (the wx/lstat guards make every individual write exclusive too).
    const second = run(["export", "--markdown", "--out", "out"], tmp, env);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("not empty");
  });
});
