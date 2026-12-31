/**
 * Cross-platform install smoke test: bun scripts/smoke.ts. Replaces the
 * POSIX shell smoke in CI — MSYS path translation makes shell-driven smoke
 * tests on Windows inherently flaky, while this runs the same everywhere.
 */
import "./test-environment";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(import.meta.dir, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "tierkeep-smoke-"));

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): string {
  // Node refuses to spawn .cmd/.bat directly since the CVE-2024-27980 fix;
  // go through cmd.exe for shim invocations on Windows.
  const isCmd = process.platform === "win32" && /\.cmd$/i.test(cmd);
  const res = spawnSync(
    isCmd ? "cmd.exe" : cmd,
    isCmd ? ["/c", cmd, ...args] : args,
    {
      encoding: "utf8",
      env,
      cwd: tmp,
    },
  );
  if (res.error || res.status !== 0) {
    throw new Error(
      `Smoke command ${path.basename(cmd)} failed (${res.signal ?? res.status ?? "spawn error"})`,
    );
  }
  return res.stdout;
}

try {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TIERKEEP_PREFIX: path.join(tmp, "prefix"),
    TIERKEEP_HOME_DIR: path.join(tmp, "install"),
  };
  delete env.TIERKEEP_HOME;
  delete env.TIERKEEP_ALIAS;
  delete env.TIERKEEP_WEB_DIR;
  delete env.TIERKEEP_UPDATE_SOURCE_URL;
  delete env.TIERKEEP_UPDATE_CHECK;

  // Neither entry point should import an unrelated project's install settings.
  writeFileSync(path.join(tmp, ".env"), "TIERKEEP_ALIAS=../unrelated\n");
  if (process.platform === "win32") {
    run(
      process.execPath,
      ["--no-env-file", path.join(repo, "scripts", "install.ts")],
      env,
    );
  } else {
    run("sh", [path.join(repo, "scripts", "install.sh")], env);
  }

  const binDir = path.join(tmp, "prefix", "bin");
  const shim = path.join(
    binDir,
    process.platform === "win32" ? "tierkeep.cmd" : "tierkeep",
  );
  const alias = path.join(
    binDir,
    process.platform === "win32" ? "tkeep.cmd" : "tkeep",
  );
  for (const launcher of [shim, alias]) {
    if (!existsSync(launcher)) throw new Error(`Missing launcher: ${launcher}`);
  }
  const version = JSON.parse(
    readFileSync(path.join(repo, "package.json"), "utf8"),
  ).version;
  const got = run(shim, ["--version"], env).trim();
  if (got !== version || run(alias, ["--version"], env).trim() !== version) {
    throw new Error("Launcher version differs from package.json");
  }

  const proj = path.join(tmp, "proj");
  run(shim, ["init", proj], env);
  run(shim, ["root", "--root", proj], env);
  const doctor = run(shim, ["doctor", "--root", proj], env);
  if (!/home dir: .*\(writable\)/.test(doctor)) {
    throw new Error("Doctor does not report a writable home dir");
  }
  if (!existsSync(path.join(tmp, "install", "web", "dist", "index.html"))) {
    throw new Error("Dashboard index.html missing from install");
  }

  if (!existsSync(path.join(tmp, "install", "web", "dist", "theme-init.js"))) {
    throw new Error("theme bootstrap missing from installed dashboard");
  }
  // demo.sh is POSIX-only dev tooling; run it against the smoke install.
  if (process.platform !== "win32") {
    run("sh", [path.join(repo, "scripts", "demo.sh")], {
      ...env,
      TMPDIR: tmp,
      PATH: binDir + path.delimiter + (process.env.PATH ?? ""),
    });
    console.log("demo: ok");
  }
  console.log("smoke: install, version, init, doctor, dashboard — all ok");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
