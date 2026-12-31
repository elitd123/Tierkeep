import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { DEFAULT_K, type SearchItem, search } from "../../core/search";
import { DIM, paint, TIER_COLOR, wantsColor } from "../../ui/color";
import { sanitizeText } from "../../ui/text";

/** One human-readable result line: id, tier, kind, rank, excerpt. Raw-source
 * hits (migration 007) render with the label 'source' plus path and short sha. */
export function formatSearchRow(hit: SearchItem, color: boolean): string {
  // One line per result: a multi-line body collapses to single spaces.
  // Sanitised: a stored body is untrusted text and must not emit escapes.
  const excerpt = sanitizeText(hit.excerpt.replace(/\s+/g, " ").trim());
  const tier = paint(TIER_COLOR[hit.tier], hit.tier, color);
  const rank = paint(DIM, hit.rank.toFixed(4), color);
  if (hit.item_type === "raw_source") {
    const where = sanitizeText(
      `${hit.path ?? ""}  ${hit.sha256?.slice(0, 8) ?? ""}`.trim(),
    );
    return `${hit.id}  ${tier}  ${paint(DIM, "source", color)}  ${rank}  ${where}  ${excerpt}`;
  }
  return `${hit.id}  ${tier}  ${hit.kind}  ${rank}  ${excerpt}`;
}

/**
 * `tierkeep search <query...>`: the tier cascade from cwd — --root does not
 * apply, the walk is the point. K defaults to 10; --k caps per call;
 * --no-home skips the user tier.
 */
export async function searchCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      k: { type: "string" },
      "no-home": { type: "boolean" },
    },
  });
  if (positionals.length === 0) {
    throw new TierkeepError(
      "usage: tierkeep search <query...> [--k <n>] [--no-home]",
      2,
    );
  }
  let k = DEFAULT_K;
  if (values.k !== undefined) {
    k = Number(values.k);
    if (!Number.isInteger(k) || k < 1) {
      throw new TierkeepError(
        `invalid --k '${values.k}' (positive integer expected)`,
        2,
      );
    }
  }
  const hits = search({
    cwd: process.cwd(),
    query: positionals.join(" "),
    k,
    noHome: values["no-home"],
  });
  const color = process.stdout.isTTY === true && wantsColor(process.stdout);
  for (const hit of hits) {
    console.log(formatSearchRow(hit, color));
  }
  return 0;
}
