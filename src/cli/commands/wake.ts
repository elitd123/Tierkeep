import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { type ContextItem, wake } from "../../core/search";
import { wantsColor } from "../../ui/color";
import { formatContextItem } from "./context";

/**
 * `tierkeep wake [--no-home]`: the standing session-start memory bundle as
 * one JSON line — no query. User-tier preferences/questions plus the most
 * recent decisions across the cascade, size-limited, tier-tagged.
 */
export async function wakeCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "no-home": { type: "boolean" } },
  });
  if (positionals.length > 0) {
    throw new TierkeepError("usage: tierkeep wake [--no-home]", 2);
  }
  const bundle: ContextItem[] = wake({
    cwd: process.cwd(),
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
