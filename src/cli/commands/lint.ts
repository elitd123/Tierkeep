import { parseArgs } from "node:util";
import { type LintResult, lintStores } from "../../core/lint";
import { DANGER, DIM, paint, TIER_COLOR, wantsColor } from "../../ui/color";
import { sanitizeText } from "../../ui/text";

/**
 * `tierkeep lint [--json]` — store hygiene over the cwd cascade: dangling
 * links are errors, orphan memories / open questions / near-dup pairs / stale
 * memories are warnings. Human table by default, `{issues, counts}` with
 * --json. Exit 1 when any issue is an error, else 0.
 */
export async function lintCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
      "no-home": { type: "boolean" },
    },
  });
  const result = lintStores({
    cwd: process.cwd(),
    noHome: values["no-home"],
  });
  if (values.json) {
    console.log(
      JSON.stringify({ issues: result.issues, counts: result.counts }, null, 2),
    );
  } else {
    printLintTable(
      result,
      process.stdout.isTTY === true && wantsColor(process.stdout),
    );
  }
  return result.counts.error > 0 ? 1 : 0;
}

/** One block per walked store: tier + store file, then its issue rows. */
export function printLintTable(result: LintResult, color: boolean): void {
  for (const store of result.stores) {
    console.log(
      `${paint(TIER_COLOR[store.tier], store.tier, color)}  ${paint(DIM, store.storeFile, color)}`,
    );
    for (const issue of result.issues) {
      if (issue.store !== store.storeFile) continue;
      const sevText = issue.severity === "error" ? "error" : "warning";
      const sev =
        issue.severity === "error"
          ? paint(DANGER, sevText.padEnd(7), color)
          : sevText.padEnd(7);
      console.log(
        `  ${sev}  ${issue.check.padEnd(13)}  ${issue.id.slice(0, 8)}  ${sanitizeText(issue.detail)}`,
      );
    }
  }
  const { error, warning, total } = result.counts;
  console.log(
    `\n${total} issue${total === 1 ? "" : "s"} across ${result.stores.length} store${result.stores.length === 1 ? "" : "s"} (${error} error, ${warning} warning)`,
  );
}
