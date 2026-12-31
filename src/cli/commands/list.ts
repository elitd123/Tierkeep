import path from "node:path";
import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import type { RawSourceRow } from "../../core/ingest";
import { type MemoryRow, readCascade, readCascadeRaw } from "../../core/lookup";
import { TIERS, type Tier } from "../../core/remember";
import { readRoots } from "../../core/root";
import { DIM, paint, TIER_COLOR, wantsColor } from "../../ui/color";
import { sanitizeText } from "../../ui/text";
import { readAllReposRows, runTui } from "../../ui/tui";

/**
 * The interactive list opens only when a human is looking: a TTY on both ends,
 * no machine-readable output requested, and no explicit --plain. Everything
 * else gets the table, so `tierkeep list | grep x` can never hang on a full-screen
 * UI waiting for a keypress.
 */
export function wantsTui(
  flags: { json?: boolean; plain?: boolean },
  streams: { stdin?: boolean; stdout?: boolean },
): boolean {
  if (flags.json || flags.plain) return false;
  return streams.stdin === true && streams.stdout === true;
}

/**
 * The interactive list opens on the cascade from cwd *plus* every registered
 * repo (REPOS group) by default — not one or the other. `--cascade` is how
 * the plain cwd walk stays reachable (and wins over an explicit `--all`).
 * The piped table keeps the cascade unless `--all`.
 */
export function wantsAllView(flags: {
  all?: boolean;
  cascade?: boolean;
}): boolean {
  return flags.cascade !== true;
}

const BODY_WIDTH = 96;

/** Body collapsed to one line and clipped — list is a table, not a dump.
 * Sanitised: a stored body is untrusted text and must not emit escapes. */
function oneLine(body: string, width = BODY_WIDTH): string {
  const flat = sanitizeText(body.replace(/\s+/g, " ").trim());
  return flat.length <= width ? flat : `${flat.slice(0, width - 1)}…`;
}

/** Short id: enough to be unique in practice, short enough to copy by eye. */
function shortId(id: string): string {
  return id.slice(0, 8);
}

export function formatListRow(
  tier: Tier,
  row: Pick<MemoryRow, "id" | "kind" | "created_at" | "use_count" | "body">,
  color: boolean,
): string {
  const used = row.use_count > 0 ? `×${row.use_count}` : "  ";
  return [
    paint(DIM, shortId(row.id).padEnd(8), color),
    paint(TIER_COLOR[tier], tier.padEnd(4), color),
    paint(DIM, row.kind.padEnd(10), color),
    paint(DIM, row.created_at.slice(0, 10), color),
    used.padEnd(4),
    oneLine(row.body),
  ].join("  ");
}

/**
 * `tierkeep list` — the inspection verb v0.1 was missing. Without it the only way
 * to see what an agent captured is `export --jsonl`, which is a measurement
 * instrument, not a human surface. Prints one line per memory in cascade walk
 * order, then a per-tier count line.
 */
export async function listCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      tier: { type: "string" },
      kind: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean" },
      plain: { type: "boolean" },
      "no-home": { type: "boolean" },
      all: { type: "boolean" },
      cascade: { type: "boolean" },
    },
  });
  const tierFilter = values.tier;
  if (tierFilter !== undefined && !TIERS.includes(tierFilter as Tier)) {
    throw new TierkeepError(
      `invalid --tier '${tierFilter}' — tiers: ${TIERS.join(" | ")}`,
      2,
    );
  }
  let limit = Number.POSITIVE_INFINITY;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new TierkeepError(
        `invalid --limit '${values.limit}' (positive integer expected)`,
        2,
      );
    }
  }

  if (
    wantsTui(values, {
      stdin: process.stdin.isTTY,
      stdout: process.stdout.isTTY,
    })
  ) {
    return runTui({
      cwd: process.cwd(),
      noHome: values["no-home"],
      tier: (tierFilter as Tier | undefined) ?? null,
      kind: values.kind ?? null,
      all: wantsAllView(values),
    });
  }

  if (values.all)
    return listAllRepos({
      tierFilter,
      kind: values.kind,
      limit,
      json: values.json === true,
    });

  const cascade = readCascade(process.cwd(), { noHome: values["no-home"] });
  const rows = cascade.flatMap(({ ref, rows }) =>
    rows.map((row) => ({ tier: ref.tier, row })),
  );
  const filtered = rows
    .filter((r) => tierFilter === undefined || r.tier === tierFilter)
    .filter((r) => values.kind === undefined || r.row.kind === values.kind)
    .slice(0, limit);
  // Raw sources (migration 007) join the non-TUI output as their own section;
  // the TUI (src/ui/tui.ts) is untouched — a follow-up.
  const rawFiltered =
    values.kind === undefined
      ? readCascadeRaw(process.cwd(), { noHome: values["no-home"] })
          .flatMap(({ ref, rows }) =>
            rows.map((row) => ({ tier: ref.tier, row })),
          )
          .filter((r) => tierFilter === undefined || r.tier === tierFilter)
          .slice(0, limit - filtered.length)
      : [];

  if (values.json) {
    console.log(
      JSON.stringify(
        [
          ...filtered.map(({ tier, row }) => ({
            ...row,
            tier,
            item_type: "memory" as const,
          })),
          ...rawFiltered.map(({ tier, row }) => ({
            ...row,
            tier,
            item_type: "raw_source" as const,
          })),
        ],
        null,
        2,
      ),
    );
    return 0;
  }

  if (filtered.length === 0 && rawFiltered.length === 0) {
    console.log(
      "no memories in range (tierkeep remember <kind> <body> to capture one)",
    );
    return 0;
  }

  const color = process.stdout.isTTY === true && wantsColor(process.stdout);
  for (const { tier, row } of filtered) {
    console.log(formatListRow(tier, row, color));
  }

  // Counts cover the whole cascade, not the filtered view — the point is to
  // see the shape of the store at a glance.
  const counts = TIERS.map(
    (t) => `${t} ${rows.filter((r) => r.tier === t).length}`,
  );
  console.log(`\n${rows.length} memories · ${counts.join(" · ")}`);

  if (rawFiltered.length > 0) {
    console.log("\nraw sources:");
    for (const { tier, row } of rawFiltered) {
      console.log(formatRawListRow(tier, row, color));
    }
    console.log(`\n${rawFiltered.length} raw sources`);
  }
  return 0;
}

/** One raw-source line in the plain table: id, tier, ingested, sha, path, excerpt. */
export function formatRawListRow(
  tier: Tier,
  row: RawSourceRow,
  color: boolean,
): string {
  return [
    paint(DIM, shortId(row.id).padEnd(8), color),
    paint(TIER_COLOR[tier], tier.padEnd(4), color),
    paint(DIM, row.ingestedAt.slice(0, 10), color),
    paint(DIM, row.sha256.slice(0, 8), color),
    oneLine(row.path, 48),
    oneLine(row.excerpt, 60),
  ].join("  ");
}

/**
 * `list --all`: every repo that registered itself, not just the cascade from
 * here. The registry lives in the home store, so a repo appears once it has run
 * `tierkeep init` — no filesystem walk, and a repo anywhere on disk is found.
 */
function listAllRepos(opts: {
  tierFilter: string | undefined;
  kind: string | undefined;
  limit: number;
  json: boolean;
}): number {
  const roots = readRoots();
  if (roots.length === 0) {
    console.log(
      "no repos registered yet (run tierkeep init in a project; the registry lives in the home store)",
    );
    return 0;
  }
  const color = process.stdout.isTTY === true && wantsColor(process.stdout);
  const collected = readAllReposRows().rows;
  const filtered = collected
    .filter((r) => opts.tierFilter === undefined || r.tier === opts.tierFilter)
    .filter((r) => opts.kind === undefined || r.row.kind === opts.kind)
    .slice(0, opts.limit);

  if (opts.json) {
    console.log(
      JSON.stringify(
        filtered.map(({ repo, tier, row }) => ({ ...row, tier, repo })),
        null,
        2,
      ),
    );
    return 0;
  }
  if (filtered.length === 0) {
    console.log("no memories in the registered repos");
    return 0;
  }
  let lastRepo = "";
  for (const { repo, tier, row } of filtered) {
    const repoPath = repo ?? "";
    if (repoPath !== lastRepo) {
      console.log(`${paint(DIM, sanitizeText(repoPath), color)}`);
      lastRepo = repoPath;
    }
    const name = path.basename(repoPath);
    console.log(
      `  ${formatListRow(tier, row, color).replace(/^/, "")}  ${paint(DIM, name, color)}`,
    );
  }
  console.log(
    `\n${filtered.length} memories · ${roots.length} repos registered`,
  );
  return 0;
}
