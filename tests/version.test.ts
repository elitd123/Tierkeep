import { expect, test } from "bun:test";
import { VERSION } from "../src/version";

test("VERSION matches package.json", async () => {
  const manifest = JSON.parse(
    await Bun.file(new URL("../package.json", import.meta.url)).text(),
  );
  expect(VERSION).toBe(manifest.version);
});
