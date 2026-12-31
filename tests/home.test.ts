import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  isDevRuntime,
  pmManagedHint,
  probeWritable,
  resolveHome,
} from "../src/core/home";

describe("resolveHome", () => {
  test("TIERKEEP_HOME overrides discovery", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tierkeep-home-"));
    const prev = process.env.TIERKEEP_HOME;
    process.env.TIERKEEP_HOME = dir;
    try {
      expect(resolveHome()).toBe(path.resolve(dir));
    } finally {
      if (prev === undefined) delete process.env.TIERKEEP_HOME;
      else process.env.TIERKEEP_HOME = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dev runtime without TIERKEEP_HOME returns null", () => {
    // Under bun test process.execPath IS the runtime, so the guard is live.
    const prev = process.env.TIERKEEP_HOME;
    delete process.env.TIERKEEP_HOME;
    try {
      expect(resolveHome()).toBeNull();
    } finally {
      if (prev !== undefined) process.env.TIERKEEP_HOME = prev;
    }
  });
});

describe("isDevRuntime", () => {
  test("true under bun test (execPath is the runtime)", () => {
    const prev = process.env.TIERKEEP_HOME;
    delete process.env.TIERKEEP_HOME;
    try {
      expect(isDevRuntime()).toBe(true);
    } finally {
      if (prev !== undefined) process.env.TIERKEEP_HOME = prev;
    }
  });
});

describe("pmManagedHint", () => {
  test("flags known package-manager versioned dirs", () => {
    expect(pmManagedHint("/opt/homebrew/Cellar/tierkeep/0.1.0/bin")).toBe(
      "/Cellar/",
    );
    expect(
      pmManagedHint(
        "/opt/example/.bun/install/global/node_modules/tierkeep/bin",
      ),
    ).toBe("/.bun/install/");
    expect(pmManagedHint("/usr/local/lib/node_modules/tierkeep/bin")).toBe(
      "/lib/node_modules/",
    );
  });

  test("recognizes managed installs on Windows", () => {
    expect(pmManagedHint("C:\\Tools\\lib\\node_modules\\tierkeep")).toBe(
      "/lib/node_modules/",
    );
  });

  test("clean dirs pass", () => {
    expect(pmManagedHint("/opt/example/Tierkeep")).toBeNull();
    expect(pmManagedHint("/opt/example/bin")).toBeNull();
  });
});

describe("probeWritable", () => {
  test("existing dir true, missing dir false", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tierkeep-probe-"));
    try {
      expect(probeWritable(dir)).toBe(true);
      expect(probeWritable(path.join(dir, "gone"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
