import { existsSync, type Stats, statSync } from "node:fs";
import path from "node:path";
import { TierkeepError } from "../core/errors";
import {
  buildGraph,
  parseProvenanceJson,
  sanitizedExcerpt,
} from "../core/graph";
import { readCascade } from "../core/lookup";
import { canonicalPath } from "../core/platform";
import { collectRoots, findRootDir } from "../core/root";
import {
  type ContextItem,
  context,
  DEFAULT_K,
  MAX_API_RESULTS,
  MAX_QUERY_CHARS,
  type SearchItem,
  search,
} from "../core/search";
import { checkForUpdate, updateCheckEnabled } from "../core/selfupdate";
import { computeStats } from "../core/stats";
import { VERSION } from "../version";
import { overview } from "./overview";

export interface ServeOptions {
  /** Directory the tier cascade starts from. */
  cwd: string;
  /** Port to listen on; 0 = ephemeral. Default 4377. */
  port?: number;
  /** Skip the user tier. */
  noHome?: boolean;
  /** Resolved static web root; null/undefined serves the API only. */
  webDir?: string | null;
}

export interface RunningServer {
  port: number;
  close(): Promise<void>;
}

const DEFAULT_PORT = 4377;

/**
 * Host allowlist: the server binds 127.0.0.1 only, and a request whose Host
 * header names anything else is a DNS-rebinding attempt — 403 before any
 * routing.
 */
const HOST_RE = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function jsonError(status: number, message: string): Response {
  return json({ error: message }, status);
}

/** Path portion of an absolute request URL, still percent-encoded. */
function rawPathOf(url: string): string {
  const schemeEnd = url.indexOf("://");
  const start = schemeEnd === -1 ? 0 : url.indexOf("/", schemeEnd + 3);
  if (start === -1) return "/";
  const q = url.indexOf("?", start);
  return url.slice(start, q === -1 ? undefined : q);
}

function statOrNull(p: string): Stats | null {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

/**
 * Static file from the web root only: the decoded path is resolved against
 * the realpathed webDir and must land inside it — `/../..` (raw or encoded)
 * never reaches the filesystem. `/` (and any directory) serves index.html.
 */
function serveStatic(webDir: string, decodedPath: string): Response {
  const rel = decodedPath === "" ? "/" : decodedPath;
  const resolved = path.resolve(webDir, `.${rel}`);
  if (resolved !== webDir && !resolved.startsWith(webDir + path.sep)) {
    return jsonError(403, "forbidden");
  }
  const file = statOrNull(resolved)?.isDirectory()
    ? path.join(resolved, "index.html")
    : resolved;
  // Expand Windows short names and follow any implicit index.html symlink
  // before checking containment and hidden path components.
  let target: string;
  try {
    target = canonicalPath(file);
  } catch {
    return jsonError(404, "not found");
  }
  if (!target.startsWith(webDir + path.sep)) return jsonError(403, "forbidden");
  const asset = statOrNull(target);
  const type = CONTENT_TYPES[path.extname(target).toLowerCase()];
  const segments = path.relative(webDir, target).split(path.sep);
  if (
    !asset?.isFile() ||
    asset.nlink !== 1 ||
    !type ||
    segments.some((name) => name.startsWith("."))
  ) {
    return jsonError(404, "not found");
  }
  // Only Vite's content-hashed assets are immutable. Recheck the shell and
  // any other stable URLs on every visit, including the theme bootstrap.
  const cache =
    /-[a-zA-Z0-9_-]{8,}\.[a-z0-9]+$/.test(path.basename(target)) &&
    !type.startsWith("text/html")
      ? "public, max-age=31536000, immutable"
      : "no-store";
  return new Response(Bun.file(target), {
    headers: { "content-type": type, "cache-control": cache },
  });
}

async function handleApi(
  pathname: string,
  req: Request,
  opts: ServeOptions,
): Promise<Response> {
  const url = new URL(req.url);
  if ((url.searchParams.get("q")?.length ?? 0) > MAX_QUERY_CHARS)
    return jsonError(400, "query too long");
  switch (pathname) {
    case "/api/root":
      return json({
        root: findRootDir(opts.cwd),
        cwd: path.resolve(opts.cwd),
        tiers: collectRoots(opts.cwd, { noHome: opts.noHome }).map(
          ({ dir, tier }) => ({ dir, tier }),
        ),
      });
    case "/api/memories":
      return json(
        readCascade(opts.cwd, { noHome: opts.noHome, readonly: true }).flatMap(
          ({ ref, rows }) =>
            rows.map((row) => ({
              id: row.id,
              kind: row.kind,
              tier: ref.tier,
              excerpt: sanitizedExcerpt(row.body),
              createdAt: row.created_at,
              lastUsedAt: row.last_used_at,
              useCount: row.use_count,
              origin: row.origin,
              provenance: parseProvenanceJson(row.provenance),
              requestedTier: row.requested_tier,
            })),
        ),
      );
    case "/api/search": {
      const query = url.searchParams.get("q") ?? "";
      let k = DEFAULT_K;
      const kRaw = url.searchParams.get("k");
      if (kRaw !== null) {
        k = Number(kRaw);
        if (!Number.isInteger(k) || k < 1 || k > MAX_API_RESULTS) {
          throw new TierkeepError(
            `invalid k '${kRaw}' (integer from 1 to ${MAX_API_RESULTS} expected)`,
            2,
          );
        }
      }
      const items: SearchItem[] = search({
        trackUsage: false,
        cwd: opts.cwd,
        query,
        k,
        noHome: opts.noHome,
      });
      return json(items);
    }
    case "/api/context": {
      const items: ContextItem[] = context({
        trackUsage: false,
        cwd: opts.cwd,
        query: url.searchParams.get("q") ?? "",
        noHome: opts.noHome,
      });
      return json(items);
    }
    case "/api/overview":
      return json(overview(opts.cwd, opts.noHome));
    case "/api/stats":
      return json(
        computeStats(opts.cwd, { noHome: opts.noHome, readonly: true }),
      );
    case "/api/graph":
      return json(
        buildGraph(opts.cwd, { noHome: opts.noHome, readonly: true }),
      );
    case "/api/update":
      // Best-effort, cached (24h TTL): memory data never waits on the network,
      // and an offline machine simply reports its last check or the error.
      if (!updateCheckEnabled()) {
        return json({
          current: VERSION,
          latest: null,
          updateAvailable: false,
          checkedAt: null,
          error: null,
        });
      }
      return json(await checkForUpdate());
    default:
      return jsonError(404, `unknown API route: ${pathname}`);
  }
}

async function route(
  req: Request,
  opts: ServeOptions,
  webDir: string | null,
): Promise<Response> {
  // Host allowlist first: a request naming any other host is a rebinding
  // attempt against the 127.0.0.1-only listener.
  const host = req.headers.get("host") ?? "";
  if (!HOST_RE.test(host)) return jsonError(403, "forbidden host");
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (
    (origin !== null && origin !== `http://${host}`) ||
    site === "cross-site" ||
    site === "same-site"
  ) {
    return jsonError(403, "forbidden origin");
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "method not allowed" }), {
      status: 405,
      headers: {
        "content-type": "application/json; charset=utf-8",
        allow: "GET, HEAD",
      },
    });
  }
  // Decode the raw path ourselves: WHATWG URL parsing would already resolve
  // %2e%2e dot-segments away, and the traversal guard needs the raw form.
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathOf(req.url));
  } catch {
    return jsonError(400, "bad request path");
  }
  if (decoded.startsWith("/api/")) {
    try {
      return await handleApi(decoded, req, opts);
    } catch (e) {
      if (e instanceof TierkeepError) {
        return jsonError(e.exitCode === 2 ? 400 : 500, e.message);
      }
      return jsonError(500, "unable to read the local store");
    }
  }
  if (webDir !== null) return serveStatic(webDir, decoded);
  if (decoded === "/") {
    return new Response(
      "API only — frontend not built (run: bun run build:web)",
      { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }
  return jsonError(404, "not found");
}

/**
 * The localhost read-only web UI + JSON API. Binds 127.0.0.1 only; every DB
 * read goes through the existing cascade read paths. Static files are served
 * from webDir with a path-traversal guard; the API routes are JSON.
 */
export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  let webDir: string | null = null;
  if (opts.webDir && existsSync(opts.webDir)) {
    // Realpath the base once: a symlinked web root must not widen the guard's
    // prefix (tmpdirs are themselves symlinks on macOS, so both sides agree).
    webDir = canonicalPath(opts.webDir);
  }
  // Warm the update cache in the background so the first /api/update call
  // usually answers from disk. Failures are captured inside the status.
  if (updateCheckEnabled()) void checkForUpdate().catch(() => {});
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? DEFAULT_PORT,
    development: false,
    async fetch(req) {
      const response = await route(req, opts, webDir);
      const headers = response.headers;
      if (!headers.has("cache-control"))
        headers.set("cache-control", "no-store");
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "no-referrer");
      headers.set("cross-origin-resource-policy", "same-origin");
      headers.set("cross-origin-opener-policy", "same-origin");
      headers.set(
        "content-security-policy",
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      return response;
    },
  });
  return {
    port: server.port ?? opts.port ?? DEFAULT_PORT,
    close: async () => {
      server.stop(true);
    },
  };
}
