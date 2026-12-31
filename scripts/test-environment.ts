import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findGitRoot, findRootDir } from "../src/core/root";

// Tree writes and Git ignore updates can walk above a fixture. Check both
// spellings since a link can point into or out of a protected directory.
export function assertSafeTempDir(dir: string): void {
  for (const candidate of [dir, realpathSync.native(dir)]) {
    if (findRootDir(candidate) || findGitRoot(candidate)) {
      throw new Error(
        "Choose a temporary directory outside a Tierkeep root or Git worktree for tests.",
      );
    }
  }
}

assertSafeTempDir(tmpdir());

// Git hooks and wrappers can redirect even an explicit git -C to a different
// repository, index, or object store. Start fixture Git with clean settings.
for (const key of Object.keys(process.env)) {
  if (/^GIT_/i.test(key)) delete process.env[key];
}
process.env.GIT_CONFIG_NOSYSTEM = "1";
// Git for Windows can reject the native null device as a config path.
process.env.GIT_CONFIG_GLOBAL = path.join(import.meta.dir, "empty.gitconfig");
process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = "core.fsmonitor";
process.env.GIT_CONFIG_VALUE_0 = "false";

delete process.env.TIERKEEP_HOME;
delete process.env.TIERKEEP_WEB_DIR;
delete process.env.TIERKEEP_UPDATE_SOURCE_URL;
delete process.env.TIERKEEP_UPDATE_CHECK;

// Bun 1.3 can pass the original process environment to synchronous children
// (including node:child_process.spawnSync) when env is omitted. Supply the
// sanitized environment for both Bun overloads, preserving explicit overrides.
Bun.spawnSync = new Proxy(Bun.spawnSync, {
  apply(spawn, receiver, args) {
    const index = Array.isArray(args[0]) ? 1 : 0;
    const options = args[index];
    if (options?.env === undefined) {
      args[index] = { ...options, env: process.env };
    }
    return Reflect.apply(spawn, receiver, args);
  },
});
