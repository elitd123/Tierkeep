import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { readHistory } from "../../core/history";
import { DIM, paint, wantsColor } from "../../ui/color";
import { sanitizeText } from "../../ui/text";

/** `tierkeep log <id>` — every body this memory has had, oldest first. */
export async function logCommand(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" } },
  });
  if (positionals.length !== 1) {
    throw new TierkeepError("usage: tierkeep log <id>", 2);
  }
  const versions = readHistory(positionals[0]);
  if (values.json) {
    console.log(JSON.stringify(versions, null, 2));
    return 0;
  }
  if (versions.length === 0) {
    console.log(
      `no history for ${positionals[0]} (history lives in the home store; a dev runtime without TIERKEEP_HOME records none)`,
    );
    return 0;
  }
  const color = process.stdout.isTTY === true && wantsColor(process.stdout);
  versions.forEach((v, i) => {
    console.log(
      [
        paint(DIM, `#${i + 1}`.padEnd(4), color),
        paint(DIM, v.op.padEnd(7), color),
        paint(DIM, v.recordedAt.slice(0, 19).replace("T", " "), color),
      ].join("  "),
    );
    // Sanitised: a historical body is untrusted text and must not emit
    // escapes; real newlines stay line breaks.
    console.log(`    ${sanitizeText(v.body).replace(/\n/g, "\n    ")}`);
  });
  return 0;
}
