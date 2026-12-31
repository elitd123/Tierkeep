import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { TierkeepError } from "./errors";
import { assertPlainFile, writePrivateFile } from "./privateFiles";

/** One place for every platform branch — macOS, Linux and Windows. */
export const isWindows = process.platform === "win32";

// Native resolution expands Windows short names before path and name checks.
export const canonicalPath = isWindows ? realpathSync.native : realpathSync;

/** The compiled binary file name on this platform. */
export function binaryFileName(): string {
  return isWindows ? "tierkeep.exe" : "tierkeep";
}

/**
 * Executable names a PATH search should try, most specific first. Windows
 * resolves the bare name through shims (tierkeep.cmd for cmd/PowerShell, an
 * extensionless sh script for Git Bash); POSIX uses a bare symlink.
 */
export function binaryPathCandidates(name: string): string[] {
  if (!isWindows) return [name];
  return [name, `${name}.exe`, `${name}.cmd`];
}

/** A PATH entry must match a complete generated launcher before updating it. */
export function readWindowsShimTarget(shimPath: string): string | null {
  try {
    if (!assertPlainFile(shimPath)) return null;
    const content = readFileSync(shimPath, "utf8").replaceAll("\r\n", "\n");
    const match =
      /^@echo off\n"([^"\n\r]+)" %\*\n$/.exec(content) ??
      /^#!\/bin\/sh\nexec "([^"\n\r]+)" "\$@"\n$/.exec(content);
    if (!match) return null;
    validateShimTarget(match[1]);
    return match[1];
  } catch {
    return null;
  }
}

export function validateShimTarget(binaryPath: string): void {
  if (
    !path.isAbsolute(binaryPath) ||
    path.basename(binaryPath).toLowerCase() !== "tierkeep.exe" ||
    /["%!$\x60\p{Cc}]/u.test(binaryPath)
  ) {
    throw new TierkeepError("invalid or unsafe Windows launcher target");
  }
}

export function writeWindowsShims(
  binDir: string,
  name: string,
  binaryPath: string,
): string[] {
  validateShimTarget(binaryPath);
  const written: string[] = [];
  // cmd.exe / PowerShell shim. %* forwards every argument verbatim.
  const cmdPath = path.join(binDir, `${name}.cmd`);
  writePrivateFile(cmdPath, `@echo off\r\n"${binaryPath}" %*\r\n`);
  written.push(cmdPath);
  // Git Bash / MSYS shim — Bash resolves extensionless names itself.
  const shPath = path.join(binDir, name);
  writePrivateFile(shPath, `#!/bin/sh\nexec "${binaryPath}" "$@"\n`);
  written.push(shPath);
  return written;
}
