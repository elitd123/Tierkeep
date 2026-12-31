import { randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { TierkeepError } from "./errors";

const SIDECARS = ["-wal", "-shm", "-journal"];

/** Advisory only. Older installations can have broader POSIX file modes. */
export function dataModeWarning(
  label: string,
  config: string,
  databases: string[],
): string | null {
  if (process.platform === "win32") return null;
  const files = databases.flatMap((db) => [
    db,
    ...SIDECARS.map((suffix) => db + suffix),
  ]);
  try {
    for (const file of [config, ...files]) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && (stat.mode & 0o077) !== 0) {
        return `${label} data has group or other permissions. Review file modes before sharing this machine.`;
      }
    }
    return null;
  } catch {
    return `could not inspect ${label} data permissions`;
  }
}

/** An absent file is fine. Never follow a dangling link or a second name
 * for a file when operating on private data or a repository ignore file. */
export function assertPlainFile(file: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new TierkeepError(`refusing linked or non-regular file: ${file}`);
  }
  return true;
}

/** Reserve new SQLite files with owner-only access before opening them. */
export function prepareDatabase(file: string, create: boolean): void {
  for (const suffix of SIDECARS) assertPlainFile(file + suffix);
  if (assertPlainFile(file) || !create) return;
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (e) {
    // Another process may have initialized this store since the check.
    if (
      (e as NodeJS.ErrnoException).code !== "EEXIST" ||
      !assertPlainFile(file)
    )
      throw e;
  }
}

/** Publish a complete file in one rename without truncating an existing link. */
export function writePrivateFile(file: string, text: string): void {
  assertPlainFile(file);
  const tmp = `${file}.new.${randomUUID()}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* preserve the original error */
    }
    throw e;
  }
}
