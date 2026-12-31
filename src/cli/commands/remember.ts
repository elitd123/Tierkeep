import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import {
  MEMORY_KINDS,
  type RememberResult,
  remember,
  type Tier,
} from "../../core/remember";

/**
 * Print the response fields, one line each: landed tier, the tier the
 * caller asked for, the downgrade flag, the id, and near-dup hints.
 */
function printResult(res: RememberResult): void {
  console.log(`tier: ${res.tier}`);
  console.log(
    `requested tier: ${res.requested_tier ?? "none (cli default repo)"}`,
  );
  console.log(
    `downgraded: ${res.downgraded ? "yes (requested tree, landed repo)" : "no"}`,
  );
  console.log(`id: ${res.id}`);
  if (res.near_dup_hint.length === 0) {
    console.log("near-dup hints: none");
  } else {
    console.log("near-dup hints:");
    for (const h of res.near_dup_hint) {
      console.log(`  ${h.id} (jaccard ${h.jaccard.toFixed(2)})`);
    }
  }
}

export async function rememberCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      scope: { type: "string" },
      source: { type: "string" },
      root: { type: "string" },
    },
  });
  if (positionals.length < 2) {
    throw new TierkeepError(
      `usage: tierkeep remember <kind> <body...> [--scope repo|tree|user] [--source <ref>] [--root <dir>]\nkinds: ${MEMORY_KINDS.join(" | ")}\nScope defaults to repo for every kind. Use --scope user only for memories meant to be shared across projects.`,
      2,
    );
  }
  const res = remember({
    cwd: process.cwd(),
    kind: positionals[0],
    body: positionals.slice(1).join(" "),
    // the CLI default is repo; absent --scope persists requested_tier
    // null — a default is not a placement decision.
    requestedTier: (values.scope as Tier | undefined) ?? null,
    origin: "cli",
    source: values.source,
    root: values.root,
  });
  printResult(res);
  return 0;
}
