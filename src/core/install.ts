import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { TierkeepError } from "./errors";
import { isWindows } from "./platform";
import { assertPlainFile } from "./privateFiles";

export interface InstallTarget {
  /** Absolute path of the binary to replace. */
  binaryPath: string;
  /** Its directory — the install home the binary resolves at runtime. */
  installDir: string;
}

function directory(dir: string): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) mkdirSync(dir, { mode: 0o700 });
  else if (!stat.isDirectory())
    throw new TierkeepError(`refusing linked or invalid directory: ${dir}`);
}

/**
 * Stage the dashboard and backups before publishing assets, then HTML, then
 * the binary. Its version decides whether a retry will run. Keep old hashed
 * assets for already open dashboards. Never recurse through a link.
 */
export function installBuilt(
  binary: string,
  webDist: string | null,
  target: InstallTarget,
): void {
  const { binaryPath, installDir } = target;
  if (path.dirname(binaryPath) !== installDir)
    throw new TierkeepError("invalid binary destination");
  directory(installDir);
  assertPlainFile(binaryPath);
  // One exclusive directory per installation also serializes publication.
  // Never reuse or remove a previous installer's in-progress rollback copies.
  const stage = path.join(installDir, ".tierkeep-install-stage");
  try {
    mkdirSync(stage, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new TierkeepError(
      `another install is active or an interrupted install left files in ${stage}. Wait for it to finish or inspect the recovery files before retrying.`,
    );
  }
  const files: {
    tmp: string;
    dest: string;
    backup: string | null;
    ino: bigint;
  }[] = [];
  let keepStage = false;
  function stageFile(source: string, dest: string): void {
    if (!assertPlainFile(source))
      throw new TierkeepError(`missing build output: ${source}`);
    const tmp = path.join(stage, `file-${files.length}`);
    // Stable asset names can be overwritten just like index.html.
    const backup = assertPlainFile(dest) ? `${tmp}.previous` : null;
    if (backup) copyFileSync(dest, backup);
    copyFileSync(source, tmp);
    files.push({
      tmp,
      dest,
      backup,
      ino: lstatSync(tmp, { bigint: true }).ino,
    });
  }
  function stageAssets(source: string, dest: string): void {
    if (!lstatSync(source).isDirectory())
      throw new TierkeepError("invalid dashboard directory");
    directory(dest);
    for (const entry of readdirSync(source)) {
      if (entry === "index.html" && source === webDist) continue;
      const src = path.join(source, entry);
      const out = path.join(dest, entry);
      if (lstatSync(src).isDirectory()) stageAssets(src, out);
      else stageFile(src, out);
    }
  }
  try {
    if (webDist) {
      const web = path.join(installDir, "web");
      directory(web);
      const dist = path.join(web, "dist");
      stageAssets(webDist, dist);
      const dest = path.join(dist, "index.html");
      stageFile(path.join(webDist, "index.html"), dest);
    }
    const stagedBin = path.join(stage, "binary");
    if (!assertPlainFile(binary)) throw new TierkeepError("missing binary");
    copyFileSync(binary, stagedBin);
    if (!isWindows) chmodSync(stagedBin, 0o755);
    let published = 0;
    try {
      for (const { tmp, dest } of files) {
        renameSync(tmp, dest);
        published++;
      }
      swapBinary(stagedBin, binaryPath);
    } catch (error) {
      // Only undo completed renames. Never remove a replacement by another writer.
      for (let i = published - 1; i >= 0; i--) {
        const { dest, backup, ino } = files[i];
        try {
          if (lstatSync(dest, { bigint: true }).ino !== ino) {
            keepStage = true;
            continue;
          }
          if (backup) renameSync(backup, dest);
          else unlinkSync(dest);
        } catch {
          // Continue restoring other files and retain any unrecovered backups.
          keepStage = true;
        }
      }
      if (keepStage)
        throw new TierkeepError(
          `install failed and rollback was incomplete — recovery files retained in ${stage} (${error instanceof Error ? error.message : String(error)})`,
        );
      throw error;
    }
  } finally {
    if (!keepStage) rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * POSIX replaces a running binary in place — the inode swap keeps the old
 * process alive on its original file. Windows locks running executables
 * against overwrite but NOT against rename, so the swap is a move-aside:
 * the old binary steps aside, the new one takes the path, and the leftover
 * is deleted best-effort (it stays locked until the process exits, and a
 * later update cleans it up).
 */
function swapBinary(staged: string, binaryPath: string): void {
  if (!isWindows) {
    renameSync(staged, binaryPath);
    return;
  }
  // Clean up leftovers from previous updates while nothing locks them.
  for (const entry of readdirSync(path.dirname(binaryPath))) {
    const prefix = `${path.basename(binaryPath)}.old.`;
    if (entry.startsWith(prefix) && /^\d+$/.test(entry.slice(prefix.length))) {
      try {
        const old = path.join(path.dirname(binaryPath), entry);
        if (assertPlainFile(old)) rmSync(old, { force: true });
      } catch {
        // A running process may still lock its own previous version.
      }
    }
  }
  let aside: string | null = null;
  if (existsSync(binaryPath)) {
    aside = `${binaryPath}.old.${process.pid}`;
    try {
      if (assertPlainFile(aside))
        throw new TierkeepError("backup path is already in use");
      renameSync(binaryPath, aside);
    } catch (e) {
      throw new TierkeepError(
        `cannot move the running binary aside — close every running tierkeep process (serve, MCP) and retry (${
          e instanceof Error ? e.message : String(e)
        })`,
      );
    }
  }
  try {
    renameSync(staged, binaryPath);
  } catch (e) {
    // Never strand the install without an executable: put the old one back.
    if (aside) {
      try {
        renameSync(aside, binaryPath);
      } catch {
        /* best effort — the aside file is still on disk for manual recovery */
      }
    }
    throw e;
  }
}
