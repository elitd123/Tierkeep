import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import {
  addLink,
  LINK_TYPES,
  type LinkType,
  matchMemoryIdsInStore,
} from "../../core/links";
import { collectRoots, type RootRef } from "../../core/root";
import { openRootStore, storeFileFor } from "../../core/storeRef";

/**
 * `tierkeep link <from> <to> [--type see_also|associated]` — resolve the one
 * store that holds BOTH ids by walking the read cascade; links are same-store
 * only (each store is a separate SQLite file), so a cross-store pair errors
 * naming both ids.
 */
export async function linkCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      type: { type: "string" },
      "no-home": { type: "boolean" },
    },
  });
  if (positionals.length !== 2) {
    throw new TierkeepError(
      "usage: tierkeep link <from-id> <to-id> [--type see_also|associated] [--no-home]",
      2,
    );
  }
  const type = (values.type ?? "see_also") as LinkType;
  if (!LINK_TYPES.includes(type)) {
    throw new TierkeepError(
      `invalid --type '${values.type}' — types: ${LINK_TYPES.join(" | ")}`,
      2,
    );
  }
  const refs = collectRoots(process.cwd(), { noHome: values["no-home"] });
  // Cascade walk: which stores hold each id (exact or unique prefix per store).
  const resolved = positionals.map((pos) => {
    const holders: { fullId: string; ref: RootRef }[] = [];
    for (const ref of refs) {
      if (ref.tier === "user" && !existsSync(storeFileFor(ref))) continue;
      const db = openRootStore(ref, { readonly: true });
      try {
        for (const fullId of matchMemoryIdsInStore(db, pos)) {
          holders.push({ fullId, ref });
        }
      } finally {
        db.close();
      }
    }
    if (holders.length === 0) {
      throw new TierkeepError(
        `no memory ${pos} in the read cascade (searched: ${refs
          .map((r) => `${r.tier} ${storeFileFor(r)}`)
          .join(", ")})`,
      );
    }
    return { input: pos, holders };
  });
  // The store holding BOTH ids (any of its resolutions), first in walk order.
  const common = resolved[0].holders.filter((h) =>
    resolved[1].holders.some((o) => o.ref.dir === h.ref.dir),
  );
  if (common.length === 0) {
    const a = resolved[0];
    const b = resolved[1];
    throw new TierkeepError(
      `cross-store link rejected: '${a.input}' (${a.holders[0].fullId}) is in the ${a.holders[0].ref.tier} store, '${b.input}' (${b.holders[0].fullId}) is in the ${b.holders[0].ref.tier} store — links are same-store only (stores are separate SQLite files); both ids: ${a.holders[0].fullId}, ${b.holders[0].fullId}`,
    );
  }
  // >1 holder for either positional in the shared store is the same exit-2
  // 'ambiguous id prefix' the sibling resolvers throw (resolveMemoryIdInStore
  // in core/links.ts, findMemory in core/lookup.ts) — never a silent common[0].
  if (common.length > 1) {
    throw new TierkeepError(
      `ambiguous id prefix '${resolved[0].input}' — matches ${common.length}: ${common.map((h) => h.fullId).join(", ")}`,
      2,
    );
  }
  const from = common[0];
  const toHolders = resolved[1].holders.filter(
    (o) => o.ref.dir === from.ref.dir,
  );
  if (toHolders.length > 1) {
    throw new TierkeepError(
      `ambiguous id prefix '${resolved[1].input}' — matches ${toHolders.length}: ${toHolders.map((h) => h.fullId).join(", ")}`,
      2,
    );
  }
  // common.length > 0 guarantees a shared dir, so toHolders is never empty.
  const toHolder = toHolders[0];
  const db = openRootStore(from.ref);
  try {
    const { id } = addLink(db, from.fullId, toHolder.fullId, type, {
      origin: "cli",
    });
    console.log(
      `linked ${from.fullId} -> ${toHolder.fullId} (${type}) as ${id} in the ${from.ref.tier} store`,
    );
    return 0;
  } finally {
    db.close();
  }
}
