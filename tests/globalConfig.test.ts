import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TierkeepError } from "../src/core/errors";
import { loadGlobalConfig, writeGlobalConfig } from "../src/core/globalConfig";

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "tierkeep-global-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function configPath(): string {
  return path.join(home, "tierkeep.config.json");
}

function writeRaw(cfg: unknown): void {
  writeFileSync(configPath(), JSON.stringify(cfg), "utf8");
}

describe("loadGlobalConfig", () => {
  test("absent tierkeep.config.json => defaults + one stderr warn", () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(loadGlobalConfig(home)).toEqual({
        decayHalfLifeDays: 30,
        usageTracking: true,
      });
      expect(err).toHaveBeenCalledTimes(1);
      expect(String((err.mock.calls as unknown[][])[0][0])).toContain(
        "tierkeep.config.json",
      );
    } finally {
      err.mockRestore();
    }
  });

  test("valid config loads without warns (writeGlobalConfig roundtrip)", () => {
    writeGlobalConfig(home, { decayHalfLifeDays: 45, usageTracking: false });
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(loadGlobalConfig(home)).toEqual({
        decayHalfLifeDays: 45,
        usageTracking: false,
      });
      expect(err).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  test("absent fields default per-field with a warn", () => {
    writeRaw({ usageTracking: false });
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(loadGlobalConfig(home)).toEqual({
        decayHalfLifeDays: 30,
        usageTracking: false,
      });
      expect(err).toHaveBeenCalledTimes(1);
      expect(String((err.mock.calls as unknown[][])[0][0])).toContain(
        "decayHalfLifeDays",
      );
    } finally {
      err.mockRestore();
    }
    writeRaw({ decayHalfLifeDays: 7 });
    const err2 = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(loadGlobalConfig(home)).toEqual({
        decayHalfLifeDays: 7,
        usageTracking: true,
      });
      expect(err2).toHaveBeenCalledTimes(1);
    } finally {
      err2.mockRestore();
    }
  });

  test("present-but-invalid is loud (TierkeepError), never coerced", () => {
    writeRaw({ decayHalfLifeDays: "30", usageTracking: true });
    expect(() => loadGlobalConfig(home)).toThrow(TierkeepError);
    writeRaw({ decayHalfLifeDays: 0, usageTracking: true });
    expect(() => loadGlobalConfig(home)).toThrow(TierkeepError);
    // NaN serializes to null in JSON — a JSON null must not slip through
    writeRaw({ decayHalfLifeDays: null, usageTracking: true });
    expect(() => loadGlobalConfig(home)).toThrow(TierkeepError);
    writeRaw({ decayHalfLifeDays: 30, usageTracking: "yes" });
    expect(() => loadGlobalConfig(home)).toThrow(TierkeepError);
  });

  test("unparseable or non-object config is loud", () => {
    writeFileSync(configPath(), "{not json", "utf8");
    expect(() => loadGlobalConfig(home)).toThrow(TierkeepError);
    writeFileSync(configPath(), "null", "utf8");
    expect(() => loadGlobalConfig(home)).toThrow(TierkeepError);
  });
});

describe("writeGlobalConfig", () => {
  test("creates the config and the home dir when missing", () => {
    const nested = path.join(home, "nested");
    writeGlobalConfig(nested, { decayHalfLifeDays: 5, usageTracking: true });
    const raw = JSON.parse(
      readFileSync(path.join(nested, "tierkeep.config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(raw.decayHalfLifeDays).toBe(5);
    expect(raw.usageTracking).toBe(true);
    expect(loadGlobalConfig(nested).decayHalfLifeDays).toBe(5);
  });
});
