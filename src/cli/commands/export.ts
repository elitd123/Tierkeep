import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { parseProvenanceJson } from "../../core/graph";
import type { HistoryEntry } from "../../core/history";
import { resolveHome } from "../../core/home";
import type { RawSourceRow } from "../../core/ingest";
import {
  type CascadeLinkRows,
  type CascadeRawRows,
  type MemoryRow,
  readCascade,
  readCascadeLinks,
  readCascadeRaw,
} from "../../core/lookup";
import { canonicalPath } from "../../core/platform";
import { TIERS, type Tier } from "../../core/remember";
import { homeDbPath, openHomeStore } from "../../db/store";
import { sanitizeText } from "../../ui/text";

/**
 * Untrusted-body stance (the one-way wiki bridge): memory bodies and raw
 * excerpts are canonical content captured from agents. They may contain
 * [[...]] wikilinks, markdown, or worse — and Obsidian renders [[...]] as
 * links. Export preserves bodies VERBATIM (the SQLite store is canonical;
 * rewriting here would silently diverge the copy). Only the generated
 * index.md and log.md excerpts pass through sanitizeText. Frontmatter scalars
 * all go through JSON.stringify (a valid YAML flow scalar), so hostile
 * provenance can never break out of the frontmatter block. And the tool never
 * writes into ~/wiki or any .tierkeep dir — see prepareOutDir/assertSafeOutDir.
 * One-way only: there is no import.
 */

export async function exportCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      jsonl: { type: "boolean" },
      markdown: { type: "boolean" },
      out: { type: "string" },
      "no-home": { type: "boolean" },
      since: { type: "string" },
      tier: { type: "string" },
      manifest: { type: "boolean" },
    },
  });
  const USAGE =
    "usage: tierkeep export --jsonl [--since <iso>] [--tier repo|tree|user] [--manifest] [--no-home] | tierkeep export --markdown --out DIR [--since <iso>] [--tier repo|tree|user] [--no-home]";
  if (values.markdown && values.jsonl) {
    throw new TierkeepError(`choose one export format — ${USAGE}`, 2);
  }
  if (!values.jsonl && !values.markdown) {
    // v0.1's only format was --jsonl; --markdown is the later bridge.
    throw new TierkeepError(USAGE, 2);
  }
  if (values.markdown && values.out === undefined) {
    throw new TierkeepError(
      `tierkeep export --markdown requires --out DIR — ${USAGE}`,
      2,
    );
  }
  if (values.markdown && values.manifest) {
    throw new TierkeepError(
      "--manifest applies to --jsonl only, not --markdown",
      2,
    );
  }
  if (values.tier !== undefined && !TIERS.includes(values.tier as Tier)) {
    throw new TierkeepError(
      `invalid --tier '${values.tier}' — tiers: ${TIERS.join(" | ")}`,
      2,
    );
  }
  const since = values.since;
  const sinceMs = since === undefined ? undefined : Date.parse(since);
  if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
    throw new TierkeepError(
      `invalid --since '${since}' (ISO date expected)`,
      2,
    );
  }

  if (values.markdown) {
    return exportMarkdown({
      cwd: process.cwd(),
      out: values.out as string,
      noHome: values["no-home"],
      tier: values.tier as Tier | undefined,
      sinceMs,
    });
  }

  const cascade = readCascade(process.cwd(), { noHome: values["no-home"] });
  const seen = new Set<string>();

  if (values.manifest) {
    // A header line, so a gate run can prove which stores it read and from
    // where. Without it, "60% capture" is a number with no cohort attached.
    console.log(
      JSON.stringify({
        _manifest: {
          cwd: process.cwd(),
          since: since ?? null,
          tier_filter: values.tier ?? null,
          stores: cascade.map(({ ref, storeFile, rows }) => ({
            tier: ref.tier,
            dir: ref.dir,
            store: storeFile,
            rows: rows.length,
          })),
        },
      }),
    );
  }

  for (const { ref, rows } of cascade) {
    if (values.tier !== undefined && ref.tier !== values.tier) continue;
    for (const row of rows) {
      if (!atOrAfter(row.created_at, sinceMs)) continue;
      // Ids are unique per store, but a copied store or a future `move` could
      // duplicate one across tiers. A gate denominator must never count a
      // memory twice.
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      console.log(JSON.stringify({ ...row, tier: ref.tier }));
    }
  }

  // Silent on success: stdout is pure JSONL and stderr stays empty, so a gate
  // script can treat any stderr output as a real warning. `--manifest` is the
  // cohort record.
  return 0;
}

function atOrAfter(timestamp: string, sinceMs: number | undefined): boolean {
  if (sinceMs === undefined) return true;
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) {
    throw new TierkeepError(`invalid stored timestamp '${timestamp}'`);
  }
  return parsed >= sinceMs;
}

/* ------------------------------------------------------------------ *
 * export --markdown: the one-way bridge to a markdown folder.         *
 *                                                                     *
 * Security guards (red-team mandated):                                *
 *  (a) realpath(DIR) must not be ~/wiki or under it, and must not sit  *
 *      under any .tierkeep dir — checked realpath + prefix + path.sep *
 *      on BOTH sides, BEFORE anything is created on disk;             *
 *  (b) DIR must not exist or be empty — refuse otherwise;             *
 *  (c) after creating DIR it is realpath'd again, and EVERY file       *
 *      written is lstat'd first AND written with flag 'wx'             *
 *      (O_CREAT|O_EXCL — atomic, never follows a symlink);            *
 *  (d) filenames are the FULL uuid, never a short id (prefix          *
 *      collisions);                                                   *
 *  (e) every YAML frontmatter scalar is JSON.stringify'd (a valid      *
 *      YAML flow scalar) — provenance/sources JSON included;           *
 *  (f) index.md / log.md excerpts pass through sanitizeText;          *
 *  (g) body pages carry the raw body verbatim (see the stance above). *
 * ------------------------------------------------------------------ */

/** A YAML frontmatter scalar: JSON.stringify output is a valid YAML flow
 * scalar (double-quoted string, flow mapping/array, null, number), so a
 * hostile string with newlines/quotes/control chars can never break the
 * frontmatter block or span lines. */
function fmScalar(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

function frontmatter(fields: [string, unknown][]): string {
  return `---\n${fields.map(([k, v]) => `${k}: ${fmScalar(v)}`).join("\n")}\n---\n`;
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const p: unknown = JSON.parse(raw);
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}

/** Filenames are the full id; anything that could escape the dir is refused. */
function safeFileStem(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id === "." || id === "..") {
    throw new TierkeepError(
      `refusing to export id '${id}': not a safe filename (full uuid expected)`,
    );
  }
  return id;
}

/**
 * realpath of a path that may not exist yet: realpath the deepest EXISTING
 * ancestor (so a symlink anywhere in the existing prefix resolves) and append
 * the missing tail. Never creates anything on disk.
 */
export function realpathOfMaybeMissing(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(canonicalPath(cur), ...tail);
}

/**
 * (a) The vault and the stores are untouchable: realDir must not equal or sit
 * under realpath(~/wiki), and must not have a .tierkeep path segment. Both
 * sides are realpath'd; containment is exact-or-prefix + path.sep.
 */
export function assertSafeOutDir(realDir: string): void {
  const realHome = canonicalPath(os.homedir());
  const wiki = path.join(realHome, "wiki");
  const realWiki = existsSync(wiki) ? canonicalPath(wiki) : wiki;
  const relative = path.relative(realWiki.toLowerCase(), realDir.toLowerCase());
  if (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  ) {
    throw new TierkeepError(
      `refusing to export into ${realDir}: it is ~/wiki or under it (${realWiki}) — the tool never writes the vault`,
    );
  }
  if (realDir.toLowerCase().split(path.sep).includes(".tierkeep")) {
    throw new TierkeepError(
      `refusing to export into ${realDir}: it is under a .tierkeep store dir — the tool never writes its own stores`,
    );
  }
}

/**
 * Resolve + guard + create the output dir. The guards run on the would-be
 * realpath BEFORE any mkdir, so a refused target is never created on disk
 * (not even an empty dir inside ~/wiki).
 */
export function prepareOutDir(outArg: string, cwd: string): string {
  const outAbs = path.resolve(cwd, outArg);
  // (a) guard the realpath of the target before touching the filesystem.
  assertSafeOutDir(realpathOfMaybeMissing(outAbs));
  // (b) DIR must not exist or be empty.
  if (existsSync(outAbs)) {
    if (!statSync(outAbs).isDirectory()) {
      throw new TierkeepError(
        `refusing to export into ${outAbs}: not a directory`,
      );
    }
    const entries = readdirSync(outAbs);
    if (entries.length > 0) {
      throw new TierkeepError(
        `refusing to export into ${outAbs}: directory is not empty (${entries.length} entries) — export --markdown writes a fresh dir only`,
      );
    }
  }
  try {
    mkdirSync(outAbs, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new TierkeepError(
      `refusing to export into ${outAbs}: cannot create it (${e instanceof Error ? e.message : String(e)}) — a dangling symlink is refused`,
    );
  }
  // (c) realpath AFTER creating; re-assert so a symlink swapped in mid-flight
  // is still caught on the resolved path.
  const realDir = canonicalPath(outAbs);
  assertSafeOutDir(realDir);
  return realDir;
}

/**
 * (c) Write one file under realDir: lstat the target first — a symlink (or any
 * pre-existing entry, i.e. the dir was not empty after all) is refused — and
 * then write with flag 'wx' (O_CREAT|O_EXCL): the create fails atomically if
 * anything appears between the lstat and the write, and it never follows a
 * symlink. The lstat check stays as the fast, descriptive refusal.
 */
export function safeWriteFile(
  realDir: string,
  rel: string,
  content: string,
): void {
  const target = path.resolve(realDir, rel);
  if (
    !target.startsWith(realDir + path.sep) ||
    canonicalPath(path.dirname(target)) !== path.dirname(target)
  ) {
    throw new TierkeepError(
      "refusing to write outside the export directory or through a linked parent",
    );
  }
  let st = null;
  try {
    st = lstatSync(target);
  } catch {
    st = null;
  }
  if (st !== null) {
    throw new TierkeepError(
      `refusing to write ${target}: ${st.isSymbolicLink() ? "it is a symlink" : "it already exists"}`,
    );
  }
  writeFileSync(target, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
}

/** The raw/ subdir, created once with the same lstat guard; mkdir itself fails
 * atomically (EEXIST) if a racer created anything between the lstat and the
 * mkdir, closing the lstat->create TOCTOU. */
function ensureRawDir(realDir: string): void {
  const rawDir = path.join(realDir, "raw");
  let st = null;
  try {
    st = lstatSync(rawDir);
  } catch {
    st = null;
  }
  if (st !== null) {
    throw new TierkeepError(
      `refusing to use ${rawDir}: ${st.isSymbolicLink() ? "it is a symlink" : "it already exists"}`,
    );
  }
  try {
    mkdirSync(rawDir, { mode: 0o700 });
  } catch (e) {
    throw new TierkeepError(
      `refusing to use ${rawDir}: cannot create it (${e instanceof Error ? e.message : String(e)})`,
    );
  }
}

interface PageLinks {
  outbound: { toId: string; type: string }[];
  inbound: { fromId: string; type: string }[];
}

/** One memory page: JSON.stringify'd frontmatter, verbatim body, ## Links. */
function memoryPage(tier: Tier, row: MemoryRow, links: PageLinks): string {
  const head = frontmatter([
    ["id", row.id],
    ["kind", row.kind],
    ["tier", tier],
    ["created", row.created_at],
    ["updated", row.updated_at],
    ["origin", row.origin],
    ["review_state", row.review_state],
    ["provenance", parseProvenanceJson(row.provenance)],
    ["sources", parseJsonArray(row.sources)],
    ["requested_tier", row.requested_tier],
  ]);
  const lines: string[] = [];
  for (const l of links.outbound) lines.push(`- [[${l.toId}]] ${l.type}`);
  for (const l of links.inbound)
    lines.push(`- [[${l.fromId}]] ${l.type} (inbound)`);
  // The body is canonical content and is preserved verbatim — [[...]] in it
  // renders as a link in Obsidian on purpose; only index/log excerpts are
  // sanitized (see the stance comment at the top of this file).
  return `${head}\n${row.body}\n\n## Links\n\n${lines.length > 0 ? lines.join("\n") : "- none"}\n`;
}

/** Longest run of `ch` in `text` — a code fence is closed early by any run of
 * its own fence char at least as long as the fence, so the fence must be
 * strictly longer than the excerpt's longest run of that char. */
function longestRun(text: string, ch: string): number {
  let longest = 0;
  let cur = 0;
  for (const c of text) {
    if (c === ch) {
      cur++;
      if (cur > longest) longest = cur;
    } else {
      cur = 0;
    }
  }
  return longest;
}

/** One raw-source page under raw/: path/sha256/size frontmatter + fenced excerpt. */
function rawPage(tier: Tier, row: RawSourceRow): string {
  const head = frontmatter([
    ["id", row.id],
    ["tier", tier],
    ["path", row.path],
    ["sha256", row.sha256],
    ["size", row.sizeBytes],
    ["ingested_at", row.ingestedAt],
    ["origin", row.origin],
    ["provenance", parseProvenanceJson(row.provenance)],
  ]);
  // Dynamic fence, never one the excerpt can close early: backticks sized past
  // the excerpt's longest backtick run (min 3); when the excerpt itself
  // contains a ``` run, tildes instead, sized past its longest tilde run
  // (min 4 — the historical ~~~~).
  const backticks = longestRun(row.excerpt, "`");
  const tildes = longestRun(row.excerpt, "~");
  const fence =
    backticks >= 3
      ? "~".repeat(Math.max(4, tildes + 1))
      : "`".repeat(Math.max(3, backticks + 1));
  return `${head}\n${fence}\n${row.excerpt}\n${fence}\n`;
}

/** One-line sanitized excerpt for index.md (a stored body is untrusted text). */
function indexExcerpt(body: string, width = 120): string {
  const flat = sanitizeText(body.replace(/\s+/g, " ").trim());
  return flat.length <= width ? flat : `${flat.slice(0, width - 1)}…`;
}

/** index.md: the MOC — memories grouped tier then kind, then raw sources. */
function indexPage(
  cwd: string,
  memories: { tier: Tier; row: MemoryRow }[],
  raws: { tier: Tier; row: RawSourceRow }[],
  exportedAt: string,
): string {
  const lines: string[] = [
    "# Tierkeep export",
    "",
    `Exported ${exportedAt} from ${cwd} — one-way bridge; the SQLite store is canonical.`,
    "",
    `- memories: ${memories.length}`,
    `- raw sources: ${raws.length}`,
    "",
  ];
  for (const tier of TIERS) {
    const inTier = memories.filter((m) => m.tier === tier);
    if (inTier.length === 0) continue;
    lines.push(`## ${tier}`, "");
    const byKind = new Map<string, { tier: Tier; row: MemoryRow }[]>();
    for (const m of inTier) {
      const list = byKind.get(m.row.kind) ?? [];
      list.push(m);
      byKind.set(m.row.kind, list);
    }
    for (const kind of [...byKind.keys()].sort()) {
      lines.push(`### ${kind}`, "");
      for (const { row } of byKind.get(kind) ?? []) {
        lines.push(`- [[${row.id}]] — ${indexExcerpt(row.body)}`);
      }
      lines.push("");
    }
  }
  if (raws.length > 0) {
    lines.push("## raw sources", "");
    for (const { row } of raws) {
      lines.push(
        `- [[raw/${row.id}]] — ${indexExcerpt(row.path, 80)} (${row.sha256.slice(0, 8)})`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n")}`;
}

/** History for exported live memories in their original stores, oldest first. */
function exportedHistory(
  locations: { id: string; repo: string }[],
): HistoryEntry[] {
  if (locations.length === 0) return [];
  const allowed = new Set(
    locations.map(({ id, repo }) => `${id}\0${realpathOfMaybeMissing(repo)}`),
  );
  const home = resolveHome();
  if (!home || !existsSync(homeDbPath(home))) return [];
  const db = openHomeStore(home, { readonly: true });
  try {
    if (
      !(db
        .query(
          "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'memory_history'",
        )
        .get() as { one: number } | null)
    ) {
      return [];
    }
    const rows = db
      .query(
        `SELECT seq, memory_id, repo, tier, op, body, kind, requested_tier, recorded_at
           FROM memory_history
          WHERE memory_id IN (SELECT value FROM json_each(?))
          ORDER BY seq ASC`,
      )
      .all(JSON.stringify(locations.map(({ id }) => id))) as {
      seq: number;
      memory_id: string;
      repo: string;
      tier: string;
      op: string;
      body: string;
      kind: string;
      requested_tier: string | null;
      recorded_at: string;
    }[];
    return rows
      .filter((r) => {
        try {
          return (
            path.isAbsolute(r.repo) &&
            allowed.has(`${r.memory_id}\0${realpathOfMaybeMissing(r.repo)}`)
          );
        } catch {
          return false;
        }
      })
      .map((r) => ({
        seq: r.seq,
        memoryId: r.memory_id,
        repo: r.repo,
        tier: r.tier,
        op: r.op as HistoryEntry["op"],
        body: r.body,
        kind: r.kind,
        requestedTier: r.requested_tier,
        recordedAt: r.recorded_at,
      }));
  } finally {
    db.close();
  }
}

/** log.md: exported memories' history, bodies through sanitizeText. */
function logPage(
  locations: { id: string; repo: string }[],
  noHome: boolean,
): string {
  if (noHome) {
    return "# Tierkeep log\n\nHistory omitted because --no-home was specified.\n";
  }
  const entries = exportedHistory(locations);
  if (entries.length === 0) {
    return "# Tierkeep log\n\nNo history for exported memories.\n";
  }
  const byMemory = new Map<string, HistoryEntry[]>();
  for (const e of entries) {
    const list = byMemory.get(e.memoryId) ?? [];
    list.push(e);
    byMemory.set(e.memoryId, list);
  }
  const lines: string[] = ["# Tierkeep log", ""];
  for (const [memoryId, list] of byMemory) {
    lines.push(`## ${memoryId}`, "");
    for (const e of list) {
      lines.push(
        `- #${e.seq} ${e.op} ${e.recordedAt} ${e.tier} ${e.kind}${e.requestedTier ? ` (requested ${e.requestedTier})` : ""}`,
      );
      // Sanitized: a historical body is untrusted text; real newlines stay.
      lines.push(`  ${sanitizeText(e.body).replace(/\n/g, "\n  ")}`, "");
    }
  }
  return `${lines.join("\n")}`;
}

interface MarkdownExportOpts {
  cwd: string;
  out: string;
  noHome?: boolean;
  tier?: Tier;
  sinceMs?: number;
}

function exportMarkdown(opts: MarkdownExportOpts): number {
  const realDir = prepareOutDir(opts.out, opts.cwd);
  const tierFilter = opts.tier;
  const inTier = (tier: Tier) =>
    tierFilter === undefined || tier === tierFilter;

  const memories = readCascade(opts.cwd, { noHome: opts.noHome })
    .filter(({ ref }) => inTier(ref.tier))
    .flatMap(({ ref, rows }) =>
      rows
        .filter((row) => atOrAfter(row.created_at, opts.sinceMs))
        .map((row) => ({ tier: ref.tier as Tier, repo: ref.dir, row })),
    );
  const raws: { tier: Tier; row: RawSourceRow }[] = readCascadeRaw(opts.cwd, {
    noHome: opts.noHome,
  })
    .filter(({ ref }) => inTier(ref.tier))
    .flatMap(({ ref, rows }: CascadeRawRows) =>
      rows
        .filter((row) => atOrAfter(row.ingestedAt, opts.sinceMs))
        .map((row) => ({ tier: ref.tier as Tier, row })),
    );
  const linkRows: CascadeLinkRows[] = readCascadeLinks(opts.cwd, {
    noHome: opts.noHome,
  });

  // Ids are unique per store; a copied store could duplicate one across
  // tiers — the export writes each id once (same rule as --jsonl).
  const seen = new Set<string>();
  const linksFor = new Map<string, PageLinks>();
  for (const { links } of linkRows) {
    for (const l of links) {
      if (l.fromId !== null) {
        const cur = linksFor.get(l.fromId) ?? { outbound: [], inbound: [] };
        if (l.toId !== null) cur.outbound.push({ toId: l.toId, type: l.type });
        linksFor.set(l.fromId, cur);
      }
      if (l.toId !== null) {
        const cur = linksFor.get(l.toId) ?? { outbound: [], inbound: [] };
        if (l.fromId !== null)
          cur.inbound.push({ fromId: l.fromId, type: l.type });
        linksFor.set(l.toId, cur);
      }
    }
  }

  let rawDirReady = false;
  let memCount = 0;
  const historyLocations: { id: string; repo: string }[] = [];
  for (const { tier, repo, row } of memories) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    historyLocations.push({ id: row.id, repo });
    safeWriteFile(
      realDir,
      `${safeFileStem(row.id)}.md`,
      memoryPage(
        tier,
        row,
        linksFor.get(row.id) ?? { outbound: [], inbound: [] },
      ),
    );
    memCount++;
  }
  let rawCount = 0;
  for (const { tier, row } of raws) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (!rawDirReady) {
      ensureRawDir(realDir);
      rawDirReady = true;
    }
    safeWriteFile(
      realDir,
      path.join("raw", `${safeFileStem(row.id)}.md`),
      rawPage(tier, row),
    );
    rawCount++;
  }
  safeWriteFile(
    realDir,
    "index.md",
    indexPage(opts.cwd, memories, raws, new Date().toISOString()),
  );
  safeWriteFile(realDir, "log.md", logPage(historyLocations, !!opts.noHome));
  console.log(
    `exported ${memCount} memories, ${rawCount} raw sources to ${realDir} (markdown)`,
  );
  return 0;
}
