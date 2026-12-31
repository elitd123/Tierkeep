import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { matchLinkIdsInStore, removeLink } from "../../core/links";
import { collectRoots } from "../../core/root";
import { openRootStore, storeFileFor } from "../../core/storeRef";

/**
 * `tierkeep unlink <link-id-prefix>` — remove one link from the store that
 * holds it (cascade walk, prefix accepted).
 */
export async function unlinkCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { "no-home": { type: "boolean" } },
  });
  if (positionals.length !== 1) {
    throw new TierkeepError("usage: tierkeep unlink <link-id> [--no-home]", 2);
  }
  const idOrPrefix = positionals[0];
  const refs = collectRoots(process.cwd(), { noHome: values["no-home"] });
  const searched: string[] = [];
  for (const ref of refs) {
    if (ref.tier === "user" && !existsSync(storeFileFor(ref))) continue;
    let hit: string | null = null;
    const db = openRootStore(ref, { readonly: true });
    try {
      // A store still at a pre-006 schema has no links table.
      const hasTable = db
        .query(
          "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'links'",
        )
        .get() as { one: number } | null;
      searched.push(`${ref.tier} ${storeFileFor(ref)}`);
      if (!hasTable) continue;
      const matches = matchLinkIdsInStore(db, idOrPrefix);
      if (matches.length > 1) {
        throw new TierkeepError(
          `ambiguous link id prefix '${idOrPrefix}' — matches ${matches.length}: ${matches.join(", ")}`,
          2,
        );
      }
      if (matches.length === 1) hit = matches[0];
    } finally {
      db.close();
    }
    if (hit) {
      const rw = openRootStore(ref);
      try {
        const { id } = removeLink(rw, hit);
        console.log(`unlinked ${id} from the ${ref.tier} store`);
        return 0;
      } finally {
        rw.close();
      }
    }
  }
  throw new TierkeepError(
    `no link ${idOrPrefix} in any store in range (searched: ${searched.join(", ") || "no stores in range"})`,
  );
}
