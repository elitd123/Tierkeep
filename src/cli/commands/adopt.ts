import os from "node:os";
import { parseArgs } from "node:util";
import {
  adoptableHarnesses,
  adoptHarness,
  adoptionFor,
  resolveTierkeepBin,
} from "../../core/adopt";
import { TierkeepError } from "../../core/errors";
import { DANGER, DIM, paint, wantsColor } from "../../ui/color";

const INSTRUCTION_WORD = {
  created: "instruction created",
  appended: "instruction appended",
  already: "instruction already present",
} as const;

const MCP_WORD = {
  registered: "mcp registered",
  already: "mcp already registered",
  manual: "mcp manual",
  failed: "mcp FAILED",
  skipped: "mcp skipped",
} as const;

export async function adoptCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "no-mcp": { type: "boolean", default: false },
    },
  });
  const known = adoptableHarnesses();
  const targets = (positionals.length ? positionals : known).map((name) => {
    const adoption = adoptionFor(name);
    if (!adoption) {
      throw new TierkeepError(
        `usage: tierkeep adopt [${known.join("|")}] [--no-mcp]\nunknown harness '${name}'`,
        2,
      );
    }
    return adoption;
  });
  const homeDir = os.homedir();
  const tk = resolveTierkeepBin();
  const doMcp = !values["no-mcp"];
  const color = wantsColor(process.stdout);

  let failures = 0;
  for (const adoption of targets) {
    const step = adoptHarness(homeDir, adoption, tk, doMcp);
    const parts: string[] = [];
    if (step.instruction) {
      parts.push(
        `${INSTRUCTION_WORD[step.instruction.outcome]} (${step.instruction.path})`,
      );
    }
    if (step.mcp) {
      parts.push(`${MCP_WORD[step.mcp.kind]}: ${step.mcp.detail}`);
      if (step.mcp.kind === "failed") failures++;
    }
    const bad = step.mcp?.kind === "failed";
    console.log(
      `${paint(bad ? DANGER : DIM, adoption.harness, color)}: ${parts.join("; ")}`,
    );
  }
  if (failures > 0) {
    console.error(`tierkeep: ${failures} harness(es) failed — see lines above`);
    return 1;
  }
  return 0;
}
