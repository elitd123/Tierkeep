import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Known per-harness global instruction files, relative to the OS home
 *. A harness counts as adopted when its file exists (symlinks
 * followed) and mentions tierkeep — a wrong path fails silently otherwise.
 */
export interface HarnessInstructionFile {
  harness: string;
  relPath: string;
}

export const HARNESS_INSTRUCTION_FILES: HarnessInstructionFile[] = [
  { harness: "home", relPath: "AGENTS.md" },
  { harness: "pi", relPath: ".pi/agent/AGENTS.md" },
  { harness: "claude", relPath: ".claude/CLAUDE.md" },
  { harness: "codex", relPath: ".codex/AGENTS.md" },
  { harness: "vibe", relPath: ".vibe/AGENTS.md" },
  { harness: "devin", relPath: ".config/devin/AGENTS.md" },
];

export interface AdoptionCheck {
  harness: string;
  /** Home-relative path, e.g. ".vibe/AGENTS.md". */
  path: string;
  ok: boolean;
  detail: string;
}

/**
 * Pure fs probe of every known harness instruction file under `homeDir`.
 * Advisory only, so it never throws: an unreadable file is a "not ok" row,
 * not a crash. existsSync/readFileSync follow symlinks, so a harness whose
 * file links to ~/AGENTS.md reports adopted.
 */
export function collectAdoptionChecks(homeDir: string): AdoptionCheck[] {
  return HARNESS_INSTRUCTION_FILES.map(({ harness, relPath }) => {
    const abs = path.join(homeDir, relPath);
    if (!existsSync(abs)) {
      return { harness, path: relPath, ok: false, detail: "missing" };
    }
    let content: string;
    try {
      content = readFileSync(abs, "utf8");
    } catch {
      return { harness, path: relPath, ok: false, detail: "unreadable" };
    }
    return content.toLowerCase().includes("tierkeep")
      ? { harness, path: relPath, ok: true, detail: relPath }
      : { harness, path: relPath, ok: false, detail: "no tierkeep line" };
  });
}
