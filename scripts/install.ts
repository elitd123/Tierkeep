/**
 * Cross-platform installer: bun --no-env-file scripts/install.ts. One implementation that
 * runs everywhere Bun does — macOS, Linux and Windows. install.sh remains as
 * a thin shim for POSIX users; Windows users run this file directly.
 *
 * Layout: everything lives under TIERKEEP_PREFIX (default ~/.local on every
 * platform, the pipx convention) — the compiled binary and dashboard in
 * share/tierkeep, launchers in bin. POSIX launchers are symlinks; Windows
 * launchers are tiny .cmd/sh shims because symlink creation there needs
 * developer mode or elevation.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { installBuilt } from "../src/core/install";
import {
  binaryFileName,
  isWindows,
  readWindowsShimTarget,
  validateShimTarget,
  writeWindowsShims,
} from "../src/core/platform";
import { assertPlainFile, writePrivateFile } from "../src/core/privateFiles";
import { checkoutSource, INSTALL_META_FILE } from "../src/core/selfupdate";

function fail(message: string, code = 1): never {
  console.error(`Error: ${message}`);
  process.exit(code);
}

function run(cmd: string, args: string[], cwd: string): void {
  const res = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (res.error || res.status !== 0) {
    fail(
      `${cmd} ${args.join(" ")} failed (exit ${res.status ?? res.error?.message})`,
    );
  }
}

// --- args + environment ----------------------------------------------------
let alias = process.env.TIERKEEP_ALIAS ?? "tkeep";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--alias") {
    if (i + 1 >= argv.length) fail("--alias needs a name", 2);
    alias = argv[++i];
  } else if (a.startsWith("--alias=")) {
    alias = a.slice("--alias=".length);
  } else if (a === "--no-alias") {
    alias = "";
  } else {
    fail(`unknown argument: ${a}`, 2);
  }
}

// The alias joins the bin dir as a filename — anything else (traversal,
// separators, "."/"..") can escape it. With the default layout,
// ../../share/tierkeep/tierkeep.exe would land exactly on the binary and
// overwrite it with a launcher pointing at itself.
if (
  alias &&
  (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(alias) ||
    /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(alias))
) {
  fail(`--alias must be a plain command name, not a path: ${alias}`, 2);
}

if (isWindows && alias.toLowerCase() === "tierkeep") alias = "";

const repoDir = realpathSync(path.resolve(import.meta.dir, ".."));
// `||` not `??`: an empty override means "use the default" (the shell
// installer's ${VAR:-default} semantics), not the empty path. TIERKEEP_ALIAS
// keeps `??` because an empty alias is a deliberate choice — no alias.
const prefix = process.env.TIERKEEP_PREFIX || path.join(os.homedir(), ".local");
const homeDirInput =
  process.env.TIERKEEP_HOME_DIR || path.join(prefix, "share", "tierkeep");
const binDirInput = path.join(prefix, "bin");

// --- layout --------------------------------------------------------------------
mkdirSync(homeDirInput, { recursive: true, mode: 0o700 });
mkdirSync(binDirInput, { recursive: true });
const homeDir = realpathSync(homeDirInput);
const binDir = realpathSync(binDirInput);
const binary = path.join(homeDir, binaryFileName());

if (homeDir === repoDir)
  fail("the install home must be outside the source checkout.");
if (path.dirname(binary) === binDir) {
  fail("the home directory and bin directory must be different.");
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

assertPlainFile(binary);
assertPlainFile(path.join(homeDir, INSTALL_META_FILE));
if (isWindows) validateShimTarget(binary);

/**
 * A launcher pointing at this install's binary is a reinstall and fine;
 * anything else is foreign. POSIX carries that as a symlink target check.
 * Windows shims are regular files, so the same protection reads the shim
 * and compares the binary it forwards to.
 */
function isOurWindowsShim(launchPath: string): boolean {
  // Mirrors the POSIX symlink check exactly: the launcher must forward to
  // THIS install's binary. NTFS is case-insensitive, hence the lowercase.
  const target = readWindowsShimTarget(launchPath);
  return target !== null && target.toLowerCase() === binary.toLowerCase();
}

function checkForeignLauncher(launchPath: string, extra = ""): void {
  if (isWindows) {
    for (const p of [launchPath, `${launchPath}.cmd`]) {
      if (assertPlainFile(p) && !isOurWindowsShim(p)) {
        fail(
          `refusing to overwrite existing path ${p}. Move it first.${extra}`,
        );
      }
    }
    return;
  }
  if (isSymlink(launchPath)) {
    let current: string;
    try {
      current = realpathSync(launchPath);
    } catch {
      current = readlinkSync(launchPath);
    }
    if (current !== binary) {
      fail(
        `refusing to overwrite symlink at ${launchPath} (current target: ${current}). Move it first.${extra}`,
      );
    }
  } else if (existsSync(launchPath)) {
    fail(`refusing to overwrite existing path ${launchPath}. Move it first.`);
  }
}

// Validate every launcher target before writing anything: a conflict must
// abort the install up front, not after the binary and main launcher are
// already swapped in.
const mainLauncher = path.join(binDir, "tierkeep");
checkForeignLauncher(mainLauncher);
if (alias && alias !== "tierkeep") {
  checkForeignLauncher(
    path.join(binDir, alias),
    " Move it first, or pass --alias with another name.",
  );
}

// --- build -------------------------------------------------------------------
run(process.execPath, ["install", "--frozen-lockfile"], repoDir);
run(process.execPath, ["run", "build"], repoDir);

let webBuild: string | null = null;
process.on("exit", () => {
  if (webBuild) rmSync(webBuild, { recursive: true, force: true });
});
const webSrc = path.join(repoDir, "web");
if (existsSync(webSrc)) {
  run(
    process.execPath,
    ["install", "--cwd", webSrc, "--frozen-lockfile"],
    repoDir,
  );
  // Vite clears its output. Never rebuild over a possible TIERKEEP_HOME
  // or copy unrelated files from the source dashboard into the install.
  webBuild = mkdtempSync(path.join(webSrc, ".install."));
  // A relative output avoids passing a drive-letter path through nested
  // package scripts on Windows.
  run(
    process.execPath,
    ["run", "build", "--outDir", path.basename(webBuild)],
    webSrc,
  );
}

const builtBinary = path.join(repoDir, "dist", binaryFileName());
installBuilt(builtBinary, webBuild, {
  binaryPath: binary,
  installDir: homeDir,
});

// --- launchers -------------------------------------------------------------------
function installLauncher(name: string): string {
  if (isWindows) {
    return writeWindowsShims(binDir, name, binary)[0];
  }
  const linkPath = path.join(binDir, name);
  if (!isSymlink(linkPath)) symlinkSync(binary, linkPath);
  return linkPath;
}

const launcher = installLauncher("tierkeep");

// --- alias --------------------------------------------------------------------------
let aliasLauncher: string | null = null;
if (alias && alias !== "tierkeep") {
  aliasLauncher = installLauncher(alias);
}

// --- install metadata ------------------------------------------------------------------
try {
  // Credentials stay in the Git credential manager, never install.json.
  const pkg = JSON.parse(
    readFileSync(path.join(repoDir, "package.json"), "utf8"),
  );
  const meta = {
    sourceUrl: checkoutSource(repoDir),
    version: pkg.version ?? "",
    installedAt: new Date().toISOString(),
  };
  writePrivateFile(
    path.join(homeDir, INSTALL_META_FILE),
    `${JSON.stringify(meta, null, 2)}\n`,
  );
} catch {
  console.error(
    "Warning: could not refresh install metadata. Check file permissions before updating.",
  );
}

// --- report ------------------------------------------------------------------------------
const v = spawnSync(binary, ["--version"], { encoding: "utf8" });
if (v.stdout) process.stdout.write(v.stdout);

for (const stale of ["mem", "lore"]) {
  const p = path.join(binDir, stale);
  if (existsSync(p) || isSymlink(p)) {
    console.log(
      `Note: a previous install left ${p} in place; remove it if you no longer use it.`,
    );
  }
}

const onPath = (process.env.PATH ?? "")
  .split(path.delimiter)
  .filter(Boolean)
  .some((d) => {
    try {
      return realpathSync(d) === binDir;
    } catch {
      return path.resolve(d) === binDir;
    }
  });
if (!onPath) {
  console.error(`Warning: ${binDir} is not on PATH.`);
  if (isWindows) {
    console.error(
      "Add it under Settings → System → About → Advanced system settings → Environment Variables, then reopen your terminal.",
    );
  } else {
    console.error(`Add this to your shell profile:`);
    console.error(`export PATH='${binDir.replaceAll("'", "'\\''")}':"$PATH"`);
  }
}

console.log("");
spawnSync(binary, ["welcome", "--installed", binary], { stdio: "inherit" });
console.log(`\n  launcher  ${launcher}`);
if (aliasLauncher) console.log(`  alias     ${aliasLauncher}`);
console.log(
  `  home      ${homeDir} (resolved from the binary; TIERKEEP_HOME overrides)\n`,
);
