import { parseArgs } from "node:util";
import { resolveTierkeepBin } from "../../core/adopt";
import { TierkeepError } from "../../core/errors";
import {
  checkForUpdate,
  performUpdate,
  updateNoticeLine,
} from "../../core/selfupdate";
import { ACCENT, DIM, paint, wantsColor } from "../../ui/color";

/**
 * `tierkeep update` — human-only self-update for the source install. Not
 * exposed over MCP: agents must never rewrite the binary they run on.
 *
 * `--check` only reports. The default flow downloads, builds, verifies and
 * atomically swaps the installed binary + dashboard. Memory stores are never
 * touched — the install home swap only replaces `tierkeep` and `web/dist`.
 */
export async function updateCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      check: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
  });
  const color = wantsColor(process.stdout);

  if (values.check) {
    const status = await checkForUpdate({ force: true });
    if (status.error) {
      console.log(
        `current ${status.current} — could not check latest: ${status.error}`,
      );
      // Shell callers must be able to tell a failed check apart from a
      // successful one: exit 1 here, 0 for a real answer either way.
      return 1;
    }
    const notice = updateNoticeLine(status);
    console.log(
      notice ??
        `current ${status.current} — up to date (latest ${status.latest})`,
    );
    return 0;
  }

  const binary = resolveTierkeepBin();
  if (!binary) {
    throw new TierkeepError(
      "no installed tierkeep binary found — update a source checkout with git pull && sh scripts/install.sh",
    );
  }
  console.log(paint(DIM, `install ${binary}`, color));
  const outcome = await performUpdate({
    binaryPath: binary,
    force: values.force,
    log: (line) => console.log(paint(DIM, line, color)),
  });
  if (outcome.outcome === "already-current") {
    console.log(
      `already up to date — ${outcome.from} is the latest version (use --force to rebuild anyway)`,
    );
    return 0;
  }
  console.log(paint(ACCENT, `updated ${outcome.from} → ${outcome.to}`, color));
  console.log(
    "restart any running tierkeep serve or MCP processes to use the new version",
  );
  return 0;
}
