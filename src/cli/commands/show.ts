import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { type LinkRow, listLinks } from "../../core/links";
import { findMemory, type MemoryRow } from "../../core/lookup";
import type { Tier } from "../../core/remember";
import { openRootStore } from "../../core/storeRef";
import { wantsColor } from "../../ui/color";
import { type PanelRow, panelFits, renderPanel } from "../../ui/panel";
import { sanitizeText } from "../../ui/text";

/**
 * Parsed-JSON display for the provenance/sources columns: entries joined
 * ", " (`key: value` for objects, bare refs for arrays); "none" when empty.
 * Invalid JSON falls back to the raw column — show never fails over display.
 */
function displayJson(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.length > 0 ? parsed.join(", ") : "none";
    }
    if (parsed && typeof parsed === "object") {
      const entries = Object.entries(parsed as Record<string, unknown>).map(
        ([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
      );
      return entries.length > 0 ? entries.join(", ") : "none";
    }
    return String(parsed);
  } catch {
    return raw;
  }
}

/** One side of the Links section as `[[id]] type` entries (wikilink shape).
 * A NULL endpoint (FK ON DELETE SET NULL after the other memory was deleted)
 * is skipped — never rendered as '[[null]]'. */
function formatLinkSide(links: LinkRow[], side: "out" | "in"): string {
  const rendered = links.flatMap((l) => {
    const id = side === "out" ? l.toId : l.fromId;
    return id === null ? [] : [sanitizeText(`[[${id}]] ${l.type}`)];
  });
  return rendered.length === 0 ? "none" : rendered.join(", ");
}

export interface ShowLinks {
  outbound: LinkRow[];
  inbound: LinkRow[];
}

export function showPanel(
  row: MemoryRow,
  tier: Tier,
  storeFile: string,
  links?: ShowLinks,
): { rows: PanelRow[]; footer: string } {
  const rows: PanelRow[] = [
    { label: "id", value: row.id },
    { label: "kind", value: row.kind },
    { label: "body", value: row.body },
    { label: "tier", value: tier, style: `tier-${tier}` },
    { label: "store", value: storeFile },
    { label: "review state", value: row.review_state },
    { label: "origin", value: row.origin },
    { label: "provenance", value: displayJson(row.provenance) },
    { label: "question status", value: row.question_status ?? "n/a" },
    { label: "answer ref", value: row.answer_ref ?? "none" },
    { label: "supersedes", value: row.supersedes ?? "none" },
    {
      label: "requested tier",
      value: row.requested_tier ?? "none (cli default repo)",
    },
    { label: "sources", value: displayJson(row.sources) },
    { label: "created at", value: row.created_at },
    { label: "updated at", value: row.updated_at },
    { label: "last used", value: row.last_used_at ?? "never" },
    { label: "use count", value: String(row.use_count) },
  ];
  // The Links section (migration 006) is appended only when the caller read
  // the links — report-panels pins the 17 field rows when it is absent.
  if (links) {
    rows.push({
      label: "links out",
      value: formatLinkSide(links.outbound, "out"),
    });
    rows.push({
      label: "links in",
      value: formatLinkSide(links.inbound, "in"),
    });
  }
  return { rows, footer: row.id };
}

/** Every `memories` column, human-readable, plus tier + holding store path. */
function printRow(
  row: MemoryRow,
  tier: string,
  storeFile: string,
  links?: ShowLinks,
): void {
  // The piped fallback of a TTY too narrow for the panel: every stored value
  // is sanitised — a body is untrusted text and must not emit escapes.
  console.log(`id: ${row.id}`);
  console.log(`kind: ${row.kind}`);
  console.log(`body: ${sanitizeText(row.body)}`);
  console.log(`tier: ${tier}`);
  console.log(`store: ${sanitizeText(storeFile)}`);
  console.log(`review state: ${row.review_state}`);
  console.log(`origin: ${row.origin}`);
  console.log(`provenance: ${sanitizeText(displayJson(row.provenance))}`);
  console.log(`question status: ${row.question_status ?? "n/a"}`);
  console.log(`answer ref: ${row.answer_ref ?? "none"}`);
  console.log(`supersedes: ${row.supersedes ?? "none"}`);
  console.log(
    `requested tier: ${row.requested_tier ?? "none (cli default repo)"}`,
  );
  console.log(`sources: ${sanitizeText(displayJson(row.sources))}`);
  console.log(`created at: ${row.created_at}`);
  console.log(`updated at: ${row.updated_at}`);
  console.log(`last used: ${row.last_used_at ?? "never"}`);
  console.log(`use count: ${row.use_count}`);
  if (links) {
    // Links section (migration 006): outbound [[to]] type, inbound [[from]] type.
    console.log(`links out: ${formatLinkSide(links.outbound, "out")}`);
    console.log(`links in: ${formatLinkSide(links.inbound, "in")}`);
  }
}

/** Stored links of one memory in its holding store; undefined on a pre-006 store. */
function readShowLinks(
  ref: Parameters<typeof openRootStore>[0],
  memoryId: string,
): ShowLinks | undefined {
  const db = openRootStore(ref, { readonly: true });
  try {
    const hasLinks = db
      .query(
        "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'links'",
      )
      .get() as { one: number } | null;
    if (!hasLinks) return undefined;
    return listLinks(db, memoryId);
  } finally {
    db.close();
  }
}

export async function showCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { "no-home": { type: "boolean" } },
  });
  if (positionals.length !== 1) {
    throw new TierkeepError("usage: tierkeep show <id> [--no-home]", 2);
  }
  const { ref, storeFile, row } = findMemory(process.cwd(), positionals[0], {
    noHome: values["no-home"],
  });
  const links = readShowLinks(ref, row.id);
  const columns = process.stdout.columns || 80;
  if (process.stdout.isTTY && panelFits(columns)) {
    console.log(
      renderPanel({
        title: "memory",
        ...showPanel(row, ref.tier, storeFile, links),
        columns,
        color: wantsColor(process.stdout),
      }),
    );
  } else {
    printRow(row, ref.tier, storeFile, links);
  }
  return 0;
}
