import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { ingestFile } from "../../core/ingest";
import { TIERS, type Tier } from "../../core/remember";
import { sanitizeText } from "../../ui/text";

/**
 * `tierkeep ingest <path> [--scope repo|tree|user] [--root <dir>]` — ingest one
 * file into the scoped store (same scope policy as remember, incl. the
 * tree->repo downgrade).
 */
export async function ingestCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      scope: { type: "string" },
      root: { type: "string" },
    },
  });
  if (positionals.length !== 1) {
    throw new TierkeepError(
      "usage: tierkeep ingest <path> [--scope repo|tree|user] [--root <dir>]",
      2,
    );
  }
  const scope = values.scope as Tier | undefined;
  if (scope !== undefined && !TIERS.includes(scope)) {
    throw new TierkeepError(
      `invalid --scope '${values.scope}' — scopes: ${TIERS.join(" | ")}`,
      2,
    );
  }
  const res = ingestFile({
    cwd: process.cwd(),
    userPath: positionals[0],
    // the CLI default is repo; absent --scope is not a placement decision.
    scope: scope ?? null,
    root: values.root,
  });
  console.log(`id: ${res.id}`);
  console.log(`tier: ${res.tier}`);
  if (res.downgraded) {
    console.log("downgraded: yes (requested tree, landed repo)");
  }
  console.log(`path: ${sanitizeText(res.path).replace(/\n/g, " ")}`);
  console.log(`sha256: ${res.sha256}`);
  console.log(`size: ${res.sizeBytes}`);
  console.log(
    `duplicate: ${res.duplicate ? "yes (same path + sha256 already ingested)" : "no"}`,
  );
  return 0;
}
