import { accessSync, constants, realpathSync } from "node:fs";
import path from "node:path";

/**
 * True when the process runs under the Bun runtime rather than a compiled
 * binary: under `bun src/cli/index.ts` execPath is the *runtime*
 * itself, so discovery would write home.sqlite into the Bun install.
 */
export function isDevRuntime(): boolean {
  const base = path.basename(realpathSync(process.execPath)).toLowerCase();
  return base === "bun" || base === "bun.exe";
}

/** Resolve an explicit data directory or the compiled executable's real
 * directory. In development the runtime directory belongs to Bun. */
export function resolveHome(): string | null {
  if (process.env.TIERKEEP_HOME) return path.resolve(process.env.TIERKEEP_HOME);
  if (isDevRuntime()) return null;
  return path.dirname(realpathSync(process.execPath));
}

/** Known package-manager versioned dirs — a home there is orphaned on upgrade. */
const PM_PATTERNS = ["/Cellar/", "/.bun/install/", "/lib/node_modules/"];

export function pmManagedHint(dir: string): string | null {
  for (const p of PM_PATTERNS) {
    if (dir.replaceAll("\\", "/").toLowerCase().includes(p.toLowerCase()))
      return p;
  }
  return null;
}

export function probeWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
