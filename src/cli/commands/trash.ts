import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { collectRoots } from "../../core/root";
import {
  findTrashed,
  purgeFromTrash,
  readRawTrash,
  readTrash,
  restoreFromTrash,
  restoreRawFromTrash,
} from "../../core/trash";
import { DIM, paint, wantsColor } from "../../ui/color";
import { sanitizeText } from "../../ui/text";

/**
 * `tierkeep trash` — the human-only view of what was deleted or replaced,
 * memories and ingested raw sources alike. Nothing here is reachable over
 * MCP: agents see the live store, never this.
 */
export async function trashCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" }, "no-home": { type: "boolean" } },
  });
  const refs = collectRoots(process.cwd(), { noHome: values["no-home"] }).map(
    (r) => ({ dir: r.dir, tier: r.tier }),
  );
  const rows = readTrash(refs);
  const rawRows = readRawTrash(refs);
  if (values.json) {
    console.log(
      JSON.stringify({ memories: rows, raw_sources: rawRows }, null, 2),
    );
    return 0;
  }
  if (rows.length === 0 && rawRows.length === 0) {
    console.log("the trash is empty");
    return 0;
  }
  const color = process.stdout.isTTY === true && wantsColor(process.stdout);
  for (const row of rows) {
    console.log(
      [
        paint(DIM, row.id.slice(0, 8), color),
        paint(DIM, row.reason.padEnd(8), color),
        paint(DIM, row.tier.padEnd(4), color),
        paint(DIM, row.deletedAt.slice(0, 10), color),
        sanitizeText(row.body.replace(/\s+/g, " ").slice(0, 70)),
      ].join("  "),
    );
  }
  for (const row of rawRows) {
    console.log(
      [
        paint(DIM, row.id.slice(0, 8), color),
        paint(DIM, `${row.reason}(raw)`.padEnd(12), color),
        paint(DIM, row.tier.padEnd(4), color),
        paint(DIM, row.deletedAt.slice(0, 10), color),
        sanitizeText(`${row.path} (${row.sha256.slice(0, 12)})`),
      ].join("  "),
    );
  }
  const total = rows.length + rawRows.length;
  console.log(
    `\n${total} in the trash · restore: tierkeep restore <id> · purge: tierkeep purge <id> --yes`,
  );
  return 0;
}

/** `tierkeep restore <id>` — put a trashed memory or raw source back where it came from. */
export async function restoreCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { "no-home": { type: "boolean" } },
  });
  if (positionals.length !== 1) {
    throw new TierkeepError("usage: tierkeep restore <id>", 2);
  }
  const id = positionals[0];
  const refs = collectRoots(process.cwd(), { noHome: values["no-home"] }).map(
    (r) => ({ dir: r.dir, tier: r.tier }),
  );
  const match = findTrashed(refs, id);
  if (match) {
    if (match.table === "trash") {
      const row = restoreFromTrash(match.ref, match.fullId);
      console.log(`restored ${row.id} into the ${match.ref.tier} store`);
    } else {
      const row = restoreRawFromTrash(match.ref, match.fullId);
      console.log(
        `restored raw source ${row.id} into the ${match.ref.tier} store`,
      );
    }
    return 0;
  }
  throw new TierkeepError(
    `no memory or raw source ${id} in the trash of any tier in range`,
  );
}

/** Remove a trash entry and its saved versions after explicit confirmation. */
export async function purgeCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { yes: { type: "boolean" }, "no-home": { type: "boolean" } },
  });
  if (positionals.length !== 1) {
    throw new TierkeepError("usage: tierkeep purge <id> --yes", 2);
  }
  if (!values.yes) {
    throw new TierkeepError(
      "refusing to purge without --yes: this removes the trash entry and saved versions",
      2,
    );
  }
  const refs = collectRoots(process.cwd(), { noHome: values["no-home"] });
  const purged = purgeFromTrash(refs, positionals[0]);
  if (purged === 0) {
    throw new TierkeepError(
      `no memory or raw source ${positionals[0]} in the trash`,
    );
  }
  console.log(`purged ${positionals[0]} from trash and version history`);
  return 0;
}
