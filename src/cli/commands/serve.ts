import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { TierkeepError } from "../../core/errors";
import { startServer } from "../../web/server";

/**
 * Static web root, first existing candidate wins: explicit --web-dir, then
 * $TIERKEEP_WEB_DIR, then web/dist next to the running binary (compiled
 * install), then the repo's web/dist (dev runtime).
 */
function resolveWebDir(webDirFlag: string | undefined): string | null {
  const candidates = [
    webDirFlag,
    process.env.TIERKEEP_WEB_DIR,
    path.join(path.dirname(realpathSync(process.execPath)), "web", "dist"),
    path.resolve(import.meta.dir, "../../../web/dist"),
  ];
  for (const c of candidates) {
    if (c !== undefined && existsSync(c)) return c;
  }
  return null;
}

/**
 * `tierkeep serve` — the localhost read-only web UI + JSON API (127.0.0.1
 * only). Prints one listening line, then serves until SIGINT/SIGTERM, which
 * close the server and exit 0.
 */
export async function serveCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      port: { type: "string" },
      "no-home": { type: "boolean" },
      "web-dir": { type: "string" },
    },
  });
  if (positionals.length > 0) {
    throw new TierkeepError(
      "usage: tierkeep serve [--port N] [--no-home] [--web-dir DIR]",
      2,
    );
  }
  let port: number | undefined;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new TierkeepError(
        `invalid --port '${values.port}' (integer 0-65535 expected, 0 = ephemeral)`,
        2,
      );
    }
  }
  const server = await startServer({
    cwd: process.cwd(),
    port,
    noHome: values["no-home"],
    webDir: resolveWebDir(values["web-dir"]),
  });
  // Exactly one line on stdout when listening — tests parse this.
  console.log(`tierkeep serve listening on http://127.0.0.1:${server.port}`);
  await new Promise<void>((resolve) => {
    let done = false;
    const shutdown = () => {
      if (done) return;
      done = true;
      server.close().then(resolve, resolve);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
  return 0;
}
