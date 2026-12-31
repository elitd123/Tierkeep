import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { type ContextItem, context } from "../../core/search";
import { paint, TIER_COLOR, wantsColor } from "../../ui/color";

export function formatContextItem(item: ContextItem, color: boolean): string {
  if (!color) return JSON.stringify(item);
  return `{${Object.entries(item)
    .map(([key, value]) => {
      const encoded = JSON.stringify(value);
      return `${JSON.stringify(key)}:${key === "tier" ? `"${paint(TIER_COLOR[item.tier], item.tier, true)}"` : encoded}`;
    })
    .join(",")}}`;
}

/**
 * `tierkeep context <query...>`: the bounded tier-tagged evidence bundle as
 * one JSON line — same ranking as search, bundled per its own caps, not K.
 */
export async function contextCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "no-home": { type: "boolean" } },
  });
  if (positionals.length === 0) {
    throw new TierkeepError(
      "usage: tierkeep context <query...> [--no-home]",
      2,
    );
  }
  const bundle: ContextItem[] = context({
    cwd: process.cwd(),
    query: positionals.join(" "),
    noHome: values["no-home"],
  });
  const color = process.stdout.isTTY === true && wantsColor(process.stdout);
  console.log(
    color
      ? `[${bundle.map((item) => formatContextItem(item, true)).join(",")}]`
      : JSON.stringify(bundle),
  );
  return 0;
}
