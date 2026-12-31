/**
 * Platform-aware compile step behind bun run build: the outfile carries
 * .exe on Windows so every consumer (installer, updater, CI smoke) can find
 * it by one rule instead of guessing per platform.
 */
import { spawnSync } from "node:child_process";

import { binaryFileName } from "../src/core/platform";

const outfile = `dist/${binaryFileName()}`;
const res = spawnSync(
  process.execPath,
  [
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "src/cli/index.ts",
    "--outfile",
    outfile,
  ],
  { stdio: "inherit" },
);
process.exit(res.status ?? 1);
