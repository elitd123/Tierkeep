import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { binaryFileName } from "../src/core/platform";
import { performUpdate } from "../src/core/selfupdate";

/**
 * End-to-end rehearsal of `tierkeep update` against a real source tree and a
 * real Bun build — the install path is the one thing a mock cannot vouch for.
 * Network is faked: the "latest version" answer comes from the copied source
 * itself and --force drives the build+swap regardless.
 */
describe("performUpdate", () => {
  let tmp: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.TIERKEEP_HOME;
    tmp = mkdtempSync(
      path.join(realpathSync.native(tmpdir()), "tierkeep-update-e2e-"),
    );
    process.env.TIERKEEP_HOME = path.join(tmp, "home");
    mkdirSync(process.env.TIERKEEP_HOME);
  });
  afterEach(
    () => {
      if (savedHome === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = savedHome;
      rmSync(tmp, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 300,
      });
    },
    // Deleting the clone + node_modules + build output is thousands of
    // small files — well over the 5s default hook budget on Windows.
    { timeout: 60000 },
  );

  test("updates an isolated install in place end to end", async () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    const source = path.join(tmp, "source");
    // Copy only build inputs, never local credentials, exports or user stores.
    mkdirSync(source);
    for (const entry of [
      "package.json",
      "bun.lock",
      "src",
      "scripts/build.ts",
      "web/package.json",
      "web/bun.lock",
      "web/src",
      "web/index.html",
      "web/vite.config.ts",
      "web/public",
      "web/tsconfig.json",
    ]) {
      const target = path.join(source, entry);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(path.join(repoRoot, entry), target, { recursive: true });
    }
    const version = JSON.parse(
      readFileSync(path.join(source, "package.json"), "utf8"),
    ).version as string;

    // The "old" install: stale binary, stale dashboard, one old hashed asset
    // and a memory-store-shaped file that must survive untouched.
    const install = path.join(tmp, "install");
    mkdirSync(path.join(install, "web", "dist", "assets"), {
      recursive: true,
    });
    const bin = path.join(install, binaryFileName());
    writeFileSync(bin, "old-binary");
    writeFileSync(
      path.join(install, "web", "dist", "index.html"),
      "<title>old</title>\n",
    );
    writeFileSync(
      path.join(install, "web", "dist", "assets", "index-OLD.js"),
      "old-js",
    );
    writeFileSync(path.join(install, "home.sqlite"), "memory-bytes");

    const meta = path.join(install, "install.json");
    writeFileSync(
      meta,
      JSON.stringify({
        sourceUrl: "https://example:dummy@localhost/test.git?sample=1",
        version: "0.1.0",
      }),
    );
    const lines: string[] = [];
    const outcome = await performUpdate({
      binaryPath: bin,
      sourceDir: source,
      force: true,
      log: (l) => lines.push(l),
    });

    expect(outcome.outcome).toBe("updated");
    expect(outcome.to).toBe(version);
    expect(JSON.parse(readFileSync(meta, "utf8")).sourceUrl).toBe(
      "https://localhost/test.git",
    );
    if (process.platform !== "win32")
      expect(statSync(meta).mode & 0o777).toBe(0o600);

    // The installed binary is the real product now.
    const run = spawnSync(bin, ["--version"], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe(version);

    // A project .env is not an instruction to redirect the compiled CLI.
    const project = path.join(tmp, "untrusted-project");
    const redirected = path.join(tmp, "redirected");
    mkdirSync(project);
    mkdirSync(redirected);
    writeFileSync(
      path.join(project, ".env"),
      `TIERKEEP_HOME=${redirected.replaceAll("\\", "/")}\n`,
    );
    const env = { ...process.env };
    delete env.TIERKEEP_HOME;
    const init = spawnSync(bin, ["init"], {
      cwd: project,
      encoding: "utf8",
      env,
    });
    expect(init.status).toBe(0);
    const doctor = spawnSync(bin, ["doctor"], {
      cwd: project,
      encoding: "utf8",
      env,
    });
    expect(doctor.stdout).toContain(`home dir: ${install}`);
    expect(existsSync(path.join(redirected, "home.sqlite"))).toBe(false);

    // Dashboard swapped; old assets retained for open tabs.
    const index = readFileSync(
      path.join(install, "web", "dist", "index.html"),
      "utf8",
    );
    expect(index).not.toContain("<title>old</title>");
    expect(index).toContain("assets/index-");
    expect(
      readFileSync(
        path.join(install, "web", "dist", "assets", "index-OLD.js"),
        "utf8",
      ),
    ).toBe("old-js");
    const assets = readdirSync(path.join(install, "web", "dist", "assets"));
    expect(
      assets.some(
        (a) =>
          a.startsWith("index-") && a.endsWith(".js") && a !== "index-OLD.js",
      ),
    ).toBe(true);

    // The data store beside the binary is never part of the swap.
    expect(readFileSync(path.join(install, "home.sqlite"), "utf8")).toBe(
      "memory-bytes",
    );
    expect(
      readdirSync(install).filter((name) =>
        name.startsWith(".tierkeep-install-"),
      ),
    ).toEqual([]);
  }, 240_000);

  test("already-current is a no-op without force", async () => {
    const install = path.join(tmp, "install2");
    mkdirSync(install, { recursive: true });
    const bin = path.join(install, binaryFileName());
    writeFileSync(bin, "binary");
    const outcome = await performUpdate({
      binaryPath: bin,
      sourceDir: path.resolve(import.meta.dir, ".."),
      versionOverride: "0.0.1",
    });
    expect(outcome.outcome).toBe("already-current");
    expect(readFileSync(bin, "utf8")).toBe("binary");
  });
});
