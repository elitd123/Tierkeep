import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { NotFoundError, TierkeepError } from "../../core/errors";
import {
  deleteRawSource,
  type FoundRawSource,
  findRawSource,
} from "../../core/ingest";
import { deleteMemory, type FoundMemory, findMemory } from "../../core/lookup";
import type { Tier } from "../../core/remember";
import { collectRoots } from "../../core/root";
import { openRootStore, storeFileFor } from "../../core/storeRef";
import { BOLD, DANGER, paint, TIER_COLOR, wantsColor } from "../../ui/color";

export function formatForgetLine(
  id: string,
  tier: Tier,
  path: string,
  color: boolean,
): string {
  return `${paint(DANGER, "forgot", color)} ${paint(BOLD, id, color)} from the ${paint(TIER_COLOR[tier], tier, color)} store: ${path}`;
}

function exactType(
  cwd: string,
  id: string,
  noHome: boolean | undefined,
): "memory" | "raw_source" | undefined {
  for (const ref of collectRoots(cwd, { noHome })) {
    if (ref.tier === "user" && !existsSync(storeFileFor(ref))) continue;
    const db = openRootStore(ref, { readonly: true });
    try {
      const memory = db.query("SELECT 1 FROM memories WHERE id = ?").get(id);
      const hasRaw = db
        .query(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'raw_sources'",
        )
        .get();
      const raw = hasRaw
        ? db.query("SELECT 1 FROM raw_sources WHERE id = ?").get(id)
        : null;
      if (memory && raw) {
        throw new TierkeepError(
          `ambiguous id '${id}' — matches a memory and a raw source`,
          2,
        );
      }
      if (memory) return "memory";
      if (raw) return "raw_source";
    } finally {
      db.close();
    }
  }
  return undefined;
}

export async function forgetCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { "no-home": { type: "boolean" } },
  });
  if (positionals.length !== 1) {
    throw new TierkeepError("usage: tierkeep forget <id> [--no-home]", 2);
  }
  const color = process.stdout.isTTY === true && wantsColor(process.stdout);
  let memory: FoundMemory | undefined;
  let raw: FoundRawSource | undefined;
  let memErr: NotFoundError | undefined;
  const exact = exactType(process.cwd(), positionals[0], values["no-home"]);
  if (exact === "memory") {
    memory = findMemory(process.cwd(), positionals[0], {
      noHome: values["no-home"],
    });
  } else if (exact === "raw_source") {
    raw = findRawSource(process.cwd(), positionals[0], {
      noHome: values["no-home"],
    });
  } else {
    try {
      memory = findMemory(process.cwd(), positionals[0], {
        noHome: values["no-home"],
      });
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
      memErr = e;
    }
    try {
      raw = findRawSource(process.cwd(), positionals[0], {
        noHome: values["no-home"],
      });
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
  }
  if (memory && raw) {
    throw new TierkeepError(
      `ambiguous id prefix '${positionals[0]}' — matches a memory and a raw source`,
      2,
    );
  }
  if (memory) {
    const { ref, row } = deleteMemory(process.cwd(), memory.row.id, {
      noHome: values["no-home"],
    });
    console.log(formatForgetLine(row.id, ref.tier, storeFileFor(ref), color));
    return 0;
  }
  if (raw) {
    const deleted = deleteRawSource(process.cwd(), raw.row.id, {
      noHome: values["no-home"],
    });
    console.log(
      `${paint(DANGER, "forgot", color)} ${paint(BOLD, deleted.row.id, color)} raw source from the ${paint(TIER_COLOR[deleted.ref.tier as Tier], deleted.ref.tier, color)} store: ${storeFileFor(deleted.ref)}`,
    );
    return 0;
  }
  throw new TierkeepError(
    `${memErr?.message} — and no raw source ${positionals[0]} in the read cascade either`,
  );
}
