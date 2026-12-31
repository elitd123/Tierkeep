import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installBuilt } from "../src/core/install";
import {
  checkForUpdate,
  checkInstallTarget,
  compareVersions,
  isNewerVersion,
  sanitizeUrl,
  UPDATE_CACHE_FILE,
  updateNoticeLine,
} from "../src/core/selfupdate";
import { VERSION } from "../src/version";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "tierkeep-selfupdate-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("compareVersions", () => {
  test("orders numeric segments", () => {
    expect(compareVersions("0.2.1", "0.2.1")).toBe(0);
    expect(compareVersions("0.2.10", "0.2.2")).toBe(1);
    expect(compareVersions("0.2.1", "0.3.0")).toBe(-1);
    expect(compareVersions("1.0.0", "0.9.9")).toBe(1);
    expect(isNewerVersion("0.2.2", "0.2.1")).toBe(true);
    expect(isNewerVersion("0.2.1", "0.2.1")).toBe(false);
    expect(isNewerVersion("0.2.0", "0.2.1")).toBe(false);
  });
});

const fakeProbe = (version: string | null, calls: number[]) => {
  return async () => {
    calls.push(1);
    if (version === null) throw new Error("offline");
    return version;
  };
};

describe("checkForUpdate", () => {
  test("reports updateAvailable when latest is newer", async () => {
    const calls: number[] = [];
    const status = await checkForUpdate({
      cacheDir: tmp,
      probe: fakeProbe("99.0.0", calls),
    });
    expect(status.updateAvailable).toBe(true);
    expect(status.latest).toBe("99.0.0");
    expect(status.current).toBe(VERSION);
    expect(updateNoticeLine(status)).toContain("tierkeep update");
    expect(calls.length).toBe(1);
  });

  test("serves fresh cache without hitting the network", async () => {
    writeFileSync(
      path.join(tmp, UPDATE_CACHE_FILE),
      JSON.stringify({ checkedAt: new Date().toISOString(), latest: "88.0.0" }),
    );
    const calls: number[] = [];
    const status = await checkForUpdate({
      cacheDir: tmp,
      probe: fakeProbe("99.0.0", calls),
    });
    expect(status.latest).toBe("88.0.0");
    expect(calls.length).toBe(0);
  });

  test("stale cache triggers a refetch", async () => {
    writeFileSync(
      path.join(tmp, UPDATE_CACHE_FILE),
      JSON.stringify({
        checkedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
        latest: "88.0.0",
      }),
    );
    const calls: number[] = [];
    const status = await checkForUpdate({
      cacheDir: tmp,
      probe: fakeProbe("99.0.0", calls),
    });
    expect(status.latest).toBe("99.0.0");
    expect(calls.length).toBe(1);
  });

  test("offline errors are captured and cached, not thrown", async () => {
    const calls: number[] = [];
    const status = await checkForUpdate({
      cacheDir: tmp,
      probe: fakeProbe(null, calls),
    });
    expect(status.updateAvailable).toBe(false);
    expect(status.error).toContain("offline");
    // A second check inside the TTL must not hammer the network again.
    const again = await checkForUpdate({
      cacheDir: tmp,
      probe: fakeProbe(null, calls),
    });
    expect(calls.length).toBe(1);
    expect(again.updateAvailable).toBe(false);
  });

  test("force bypasses the cache", async () => {
    writeFileSync(
      path.join(tmp, UPDATE_CACHE_FILE),
      JSON.stringify({ checkedAt: new Date().toISOString(), latest: "88.0.0" }),
    );
    const calls: number[] = [];
    await checkForUpdate({
      cacheDir: tmp,
      force: true,
      probe: fakeProbe("99.0.0", calls),
    });
    expect(calls.length).toBe(1);
  });

  test("up-to-date versions produce no notice", async () => {
    const status = await checkForUpdate({
      cacheDir: tmp,
      probe: fakeProbe("0.0.1", calls_stub),
    });
    expect(status.updateAvailable).toBe(false);
    expect(updateNoticeLine(status)).toBeNull();
  });
});
const calls_stub: number[] = [];

function expectNoStaging(install: string): void {
  expect(
    fs
      .readdirSync(install)
      .filter((name) => name.startsWith(".tierkeep-install-")),
  ).toEqual([]);
}

describe("installBuilt", () => {
  function stage(webDist: string) {
    mkdirSync(path.join(webDist, "assets"), { recursive: true });
    writeFileSync(path.join(webDist, "index.html"), "<title>new</title>\n");
    writeFileSync(path.join(webDist, "assets", "index-NEW.js"), "new-js");
  }

  test("a second installer cannot replace an active install or its recovery files", () => {
    const installDir = path.join(tmp, "install");
    const binaryPath = path.join(installDir, "tierkeep");
    const active = path.join(installDir, ".tierkeep-install-stage");
    const backup = path.join(active, "file-0.previous");
    const binary = path.join(tmp, "new-bin");
    mkdirSync(active, { recursive: true });
    writeFileSync(backup, "previous dashboard");
    writeFileSync(binaryPath, "running binary");
    writeFileSync(binary, "new binary");
    const install = () =>
      installBuilt(binary, null, { binaryPath, installDir });
    expect(install).toThrow(/another install|interrupted install/);
    expect(readFileSync(binaryPath, "utf8")).toBe("running binary");
    expect(readFileSync(backup, "utf8")).toBe("previous dashboard");
    fs.renameSync(active, path.join(tmp, "recovery"));
    install();
    expect(readFileSync(binaryPath, "utf8")).toBe("new binary");
    expectNoStaging(installDir);
  });

  for (const existing of [true, false]) {
    for (const failAt of ["index", "binary"]) {
      test(`rolls back a failed ${failAt} publication on ${existing ? "update" : "first install"}`, () => {
        const installDir = path.join(tmp, "install");
        const binaryPath = path.join(installDir, "tierkeep");
        const dist = path.join(installDir, "web", "dist");
        const index = path.join(dist, "index.html");
        const stable = path.join(dist, "icon.svg");
        const binary = path.join(tmp, "new-bin");
        const web = path.join(tmp, "build");
        stage(web);
        writeFileSync(path.join(web, "icon.svg"), "new-icon");
        writeFileSync(binary, "new-binary");
        if (existing) {
          mkdirSync(dist, { recursive: true });
          writeFileSync(binaryPath, "old-binary");
          writeFileSync(index, "old-index");
          writeFileSync(stable, "old-icon");
          writeFileSync(path.join(dist, "unrelated"), "keep");
        }

        const rename = fs.renameSync;
        let failed = false;
        const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
          if (!failed && to === (failAt === "index" ? index : binaryPath)) {
            failed = true;
            expect(readFileSync(stable, "utf8")).toBe("new-icon");
            if (failAt === "binary")
              expect(readFileSync(index, "utf8")).toContain("new");
            throw new Error("publication failed");
          }
          rename(from, to);
        });
        try {
          expect(() =>
            installBuilt(binary, web, { binaryPath, installDir }),
          ).toThrow("publication failed");
        } finally {
          spy.mockRestore();
        }
        expect(failed).toBe(true);
        if (existing) {
          expect(readFileSync(binaryPath, "utf8")).toBe("old-binary");
          expect(readFileSync(index, "utf8")).toBe("old-index");
          expect(readFileSync(stable, "utf8")).toBe("old-icon");
          expect(readFileSync(path.join(dist, "unrelated"), "utf8")).toBe(
            "keep",
          );
        } else {
          for (const file of [binaryPath, index, stable])
            expect(existsSync(file)).toBe(false);
        }
        expect(existsSync(path.join(dist, "assets", "index-NEW.js"))).toBe(
          false,
        );
        expectNoStaging(installDir);
        installBuilt(binary, web, { binaryPath, installDir });
        expect(readFileSync(binaryPath, "utf8")).toBe("new-binary");
        expect(readFileSync(index, "utf8")).toContain("new");
        expect(readFileSync(stable, "utf8")).toBe("new-icon");
        expectNoStaging(installDir);
      });
    }
  }

  test("keeps a concurrent replacement and the backup if rollback is incomplete", () => {
    const installDir = path.join(tmp, "install");
    const binaryPath = path.join(installDir, "tierkeep");
    const dist = path.join(installDir, "web", "dist");
    const index = path.join(dist, "index.html");
    const binary = path.join(tmp, "new-bin");
    const web = path.join(tmp, "build");
    const replacement = path.join(tmp, "other-index");
    stage(web);
    mkdirSync(dist, { recursive: true });
    writeFileSync(binary, "new-binary");
    writeFileSync(binaryPath, "old-binary");
    writeFileSync(index, "old-index");
    writeFileSync(replacement, "other-writer");

    const rename = fs.renameSync;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === binaryPath && existsSync(replacement)) {
        rename(replacement, index);
        throw new Error("publication failed");
      }
      rename(from, to);
    });
    try {
      expect(() =>
        installBuilt(binary, web, { binaryPath, installDir }),
      ).toThrow(/rollback was incomplete/);
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(binaryPath, "utf8")).toBe("old-binary");
    expect(readFileSync(index, "utf8")).toBe("other-writer");
    const recovery = fs
      .readdirSync(installDir)
      .filter((name) => name.startsWith(".tierkeep-install-"));
    expect(recovery).toHaveLength(1);
    const dir = path.join(installDir, recovery[0]);
    expect(
      fs
        .readdirSync(dir)
        .map((name) => readFileSync(path.join(dir, name), "utf8")),
    ).toContain("old-index");
  });

  test("swaps binary and index atomically, keeps old hashed assets", () => {
    const install = path.join(tmp, "install");
    const distTarget = path.join(install, "web", "dist", "assets");
    mkdirSync(distTarget, { recursive: true });
    const bin = path.join(install, "tierkeep");
    writeFileSync(bin, "old-binary");
    writeFileSync(
      path.join(install, "web", "dist", "index.html"),
      "<title>old</title>\n",
    );
    writeFileSync(path.join(distTarget, "index-OLD.js"), "old-js");

    const build = path.join(tmp, "build");
    mkdirSync(build, { recursive: true });
    const newBin = path.join(build, "tierkeep");
    writeFileSync(newBin, "new-binary");
    const webDist = path.join(build, "webdist");
    mkdirSync(webDist, { recursive: true });
    stage(webDist);

    installBuilt(newBin, webDist, { binaryPath: bin, installDir: install });

    expect(readFileSync(bin, "utf8")).toBe("new-binary");
    expect(
      readFileSync(path.join(install, "web", "dist", "index.html"), "utf8"),
    ).toBe("<title>new</title>\n");
    // Additive copy: both generations of hashed assets coexist.
    expect(readFileSync(path.join(distTarget, "index-OLD.js"), "utf8")).toBe(
      "old-js",
    );
    expect(readFileSync(path.join(distTarget, "index-NEW.js"), "utf8")).toBe(
      "new-js",
    );
    // No temp swap files left behind.
    expectNoStaging(install);
  });
});

describe("checkInstallTarget", () => {
  test("refuses package-manager-managed dirs", () => {
    expect(() =>
      checkInstallTarget("/usr/local/Cellar/tierkeep/0.2.1/bin/tierkeep"),
    ).toThrow(/package-manager/);
  });

  // chmod permission bits are POSIX; Windows ACLs do not honor them and CI
  // runners often run elevated, where even ACLs would not block the write.
  test.skipIf(process.platform === "win32")(
    "refuses unwritable install dirs",
    () => {
      const install = path.join(tmp, "locked");
      mkdirSync(install);
      writeFileSync(path.join(install, "tierkeep"), "bin");
      chmodSync(install, 0o555);
      try {
        expect(() =>
          checkInstallTarget(path.join(install, "tierkeep")),
        ).toThrow(/not writable/);
      } finally {
        chmodSync(install, 0o755);
      }
    },
  );

  test("accepts a normal writable install dir", () => {
    const install = path.join(tmp, "share", "tierkeep");
    mkdirSync(install, { recursive: true });
    writeFileSync(path.join(install, "tierkeep"), "bin");
    const target = checkInstallTarget(path.join(install, "tierkeep"));
    expect(target.installDir).toBe(install);
  });
});

describe("cloneLatestSource + sourceUrlCandidates", () => {
  test("an extracted archive never inherits a parent repository's update source", async () => {
    const { spawnSync } = await import("node:child_process");
    const { checkoutSource } = await import("../src/core/selfupdate");
    const archive = path.join(tmp, "source");
    mkdirSync(archive);
    for (const [dir, name] of [
      [tmp, "unrelated"],
      [archive, "tierkeep"],
    ] as const) {
      expect(checkoutSource(archive)).toBe("");
      const url = `https://example.org/${name}.git`;
      for (const args of [
        ["init", "-q"],
        ["remote", "add", "origin", `${url}?test=1`],
      ]) {
        expect(spawnSync("git", args, { cwd: dir }).status).toBe(0);
      }
      expect(checkoutSource(dir)).toBe(url);
    }
  });

  test("clones a git remote and reads its version", async () => {
    const { spawnSync } = await import("node:child_process");
    const origin = path.join(tmp, "origin");
    mkdirSync(origin);
    writeFileSync(path.join(origin, "package.json"), '{"version":"99.0.0"}\n');
    for (const args of [
      ["init", "-b", "main"],
      ["add", "package.json"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "x"],
    ]) {
      expect(spawnSync("git", args, { cwd: origin }).status).toBe(0);
    }
    const saved = process.env.TIERKEEP_UPDATE_SOURCE_URL;
    process.env.TIERKEEP_UPDATE_SOURCE_URL = origin;
    try {
      const dest = path.join(tmp, "clone-out");
      mkdirSync(dest);
      const { cloneLatestSource } = await import("../src/core/selfupdate");
      const result = await cloneLatestSource(dest);
      expect(result.version).toBe("99.0.0");
      expect(existsSync(path.join(result.sourceDir, "package.json"))).toBe(
        true,
      );
    } finally {
      if (saved === undefined) delete process.env.TIERKEEP_UPDATE_SOURCE_URL;
      else process.env.TIERKEEP_UPDATE_SOURCE_URL = saved;
    }
  });

  test("falls through candidates and reports every failure", async () => {
    const { spawnSync: _s } = await import("node:child_process");
    const saved = process.env.TIERKEEP_UPDATE_SOURCE_URL;
    process.env.TIERKEEP_UPDATE_SOURCE_URL = path.join(tmp, "does-not-exist");
    try {
      const dest = path.join(tmp, "clone-fail");
      mkdirSync(dest);
      const { cloneLatestSource } = await import("../src/core/selfupdate");
      await expect(cloneLatestSource(dest)).rejects.toThrow(/could not fetch/);
    } finally {
      if (saved === undefined) delete process.env.TIERKEEP_UPDATE_SOURCE_URL;
      else process.env.TIERKEEP_UPDATE_SOURCE_URL = saved;
    }
  });

  test("install metadata source URL wins over the canonical remotes", async () => {
    const { sourceUrlCandidates, INSTALL_META_FILE } = await import(
      "../src/core/selfupdate"
    );
    const install = path.join(tmp, "meta-install");
    mkdirSync(install);
    writeFileSync(
      path.join(install, INSTALL_META_FILE),
      JSON.stringify({ sourceUrl: "git@example.com:me/fork.git" }),
    );
    const saved = process.env.TIERKEEP_UPDATE_SOURCE_URL;
    delete process.env.TIERKEEP_UPDATE_SOURCE_URL;
    try {
      const urls = sourceUrlCandidates(install);
      expect(urls[0]).toBe("git@example.com:me/fork.git");
      expect(urls.length).toBe(3);
      // A set override is strict: exactly that one source, nothing else.
      process.env.TIERKEEP_UPDATE_SOURCE_URL = "/tmp/mirror";
      expect(sourceUrlCandidates(install)).toEqual(["/tmp/mirror"]);
    } finally {
      if (saved === undefined) delete process.env.TIERKEEP_UPDATE_SOURCE_URL;
      else process.env.TIERKEEP_UPDATE_SOURCE_URL = saved;
    }
  });
});

describe("sanitizeUrl", () => {
  test("strips embedded credentials from https URLs only", () => {
    expect(sanitizeUrl("https://user:secret-token@github.com/x/y.git")).toBe(
      "https://github.com/x/y.git",
    );
    expect(sanitizeUrl("http://user@h/x")).toBe("http://h/x");
    expect(sanitizeUrl("git@github.com:x/y.git")).toBe(
      "git@github.com:x/y.git",
    );
    expect(sanitizeUrl("https://github.com/x/y.git")).toBe(
      "https://github.com/x/y.git",
    );
  });
});

describe("installBuilt staging", () => {
  test("a staging failure leaves the running install untouched", () => {
    const install = path.join(tmp, "install-fail");
    mkdirSync(path.join(install, "web", "dist"), { recursive: true });
    const bin = path.join(install, "tierkeep");
    writeFileSync(bin, "old-binary");
    writeFileSync(path.join(install, "web", "dist", "index.html"), "old-index");

    const build = path.join(tmp, "build-fail");
    mkdirSync(build, { recursive: true });
    const newBin = path.join(build, "tierkeep");
    writeFileSync(newBin, "new-binary");
    const webDist = path.join(build, "webdist");
    // A directory in place of index.html fails validation during staging.
    mkdirSync(path.join(webDist, "index.html"), { recursive: true });

    expect(() =>
      installBuilt(newBin, webDist, { binaryPath: bin, installDir: install }),
    ).toThrow();
    // Nothing visible changed: old binary, old index, no temp litter.
    expect(readFileSync(bin, "utf8")).toBe("old-binary");
    expect(
      readFileSync(path.join(install, "web", "dist", "index.html"), "utf8"),
    ).toBe("old-index");
    expectNoStaging(install);
  });
});

test("credentials and query strings do not survive into update metadata", async () => {
  const { sourceUrlCandidates, INSTALL_META_FILE } = await import(
    "../src/core/selfupdate"
  );
  const remote =
    "https://user:example@localhost/owner/fork.git?key=example#part";
  expect(sanitizeUrl(remote)).toBe("https://localhost/owner/fork.git");
  expect(sanitizeUrl("ssh://git:example@localhost/owner/fork.git")).toBe(
    "ssh://git@localhost/owner/fork.git",
  );
  writeFileSync(
    path.join(tmp, INSTALL_META_FILE),
    JSON.stringify({ sourceUrl: remote }),
  );
  expect(sourceUrlCandidates(tmp)[0]).toBe("https://localhost/owner/fork.git");
});

test("unsafe update sources cannot become git options or remote helpers", async () => {
  const { sourceUrlCandidates, INSTALL_META_FILE } = await import(
    "../src/core/selfupdate"
  );
  for (const sourceUrl of [
    "--config=invalid",
    "relative/path",
    "unknown::fixture",
    "https://example.com/\ntext",
  ]) {
    writeFileSync(
      path.join(tmp, INSTALL_META_FILE),
      JSON.stringify({ sourceUrl }),
    );
    expect(sourceUrlCandidates(tmp)).not.toContain(sourceUrl);
  }
});

test.skipIf(process.platform === "win32")(
  "linked dashboard directories cannot redirect an update",
  () => {
    const install = path.join(tmp, "installed");
    const foreign = path.join(tmp, "foreign");
    const web = path.join(tmp, "built");
    for (const dir of [install, foreign, web]) mkdirSync(dir);
    const old = path.join(install, "tierkeep");
    const binary = path.join(tmp, "bin");
    writeFileSync(old, "before");
    writeFileSync(binary, "after");
    writeFileSync(path.join(web, "index.html"), "new");
    symlinkSync(foreign, path.join(install, "web"));
    expect(() =>
      installBuilt(binary, web, { binaryPath: old, installDir: install }),
    ).toThrow(/link/);
    expect(readFileSync(old, "utf8")).toBe("before");
    expect(existsSync(path.join(foreign, "dist"))).toBe(false);
  },
);

test("automatic checks require explicit opt-in", async () => {
  const { updateCheckEnabled } = await import("../src/core/selfupdate");
  const saved = process.env.TIERKEEP_UPDATE_CHECK;
  try {
    delete process.env.TIERKEEP_UPDATE_CHECK;
    expect(updateCheckEnabled()).toBe(false);
    process.env.TIERKEEP_UPDATE_CHECK = "1";
    expect(updateCheckEnabled()).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.TIERKEEP_UPDATE_CHECK;
    else process.env.TIERKEEP_UPDATE_CHECK = saved;
  }
});
test("malformed cached versions never reach the shell", async () => {
  writeFileSync(
    path.join(tmp, UPDATE_CACHE_FILE),
    JSON.stringify({
      checkedAt: new Date().toISOString(),
      latest: "99.0.0\ntext",
    }),
  );
  const result = await checkForUpdate({
    cacheDir: tmp,
    probe: fakeProbe("0.0.1", []),
  });
  expect(result.latest).toBe("0.0.1");
});
