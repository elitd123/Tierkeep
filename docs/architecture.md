# Architecture and verification

Tierkeep has three entry points. The CLI handles human interaction, the MCP server handles JSON-RPC over stdio, and `serve` exposes a read-only HTTP API and a compiled React dashboard. They share the same scope, ranking and storage code.

```text
CLI and terminal UI       MCP stdio       Loopback HTTP API
         |                    |                    |
         +--------------------+--------------------+
                              |
                 Scope resolution and core operations
                              |
                     SQLite stores and FTS5
               project  /  ancestors  /  user home
```

## Where changes belong

| Area | Responsibility |
| --- | --- |
| [CLI](../src/cli/index.ts) and [commands](../src/cli/commands) | Parse flags, choose human or machine output, and return meaningful exit codes. |
| [MCP](../src/mcp/server.ts) | Validate tool inputs and return structured results. Keep stdout reserved for the protocol. |
| [Root discovery](../src/core/root.ts) and [store access](../src/core/storeRef.ts) | Resolve scope, honor Git boundaries, and select the correct database for each root. |
| [Database](../src/db/store.ts) and [migrations](../src/db/migrations) | Open stores, configure SQLite, reject newer schemas and apply pending migrations. |
| [Capture](../src/core/remember.ts), [search](../src/core/search.ts) and [deduplication](../src/db/dedupe.ts) | Normalize text, rank matches, account for usage and identify similar notes. |
| [History](../src/core/history.ts) and [trash](../src/core/trash.ts) | Keep prior versions separate from normal retrieval and allow human recovery. |
| [Statistics](../src/core/stats.ts), [graph](../src/core/graph.ts) and [lint](../src/core/lint.ts) | Calculate diagnostics and relationships without duplicating them in clients. |
| [Web server](../src/web/server.ts) and [dashboard](../web/src) | Check request boundaries, read stores, serve bundled assets and render untrusted text safely. |
| [Installer](../scripts/install.ts), [updates](../src/core/selfupdate.ts) and [file replacement](../src/core/install.ts) | Build from source, verify an update and stage files beside the target. |

## Storage rules

A repository stores its configuration and database in `.tierkeep/`. Each initialized ancestor can supply another tree store. The user store lives under the data home. A CLI write defaults to repo scope. MCP requires the caller to choose a scope. A tree write falls back to repo if there is no initialized parent. The result tells the caller where the note landed.

A read walks initialized directories from the working directory upward, stopping at a root with `cascade: false`. The user tier follows unless excluded. The same note may be local to an ancestor and appear at tree scope to its children. The scope describes visibility during this walk. It is not a filesystem permission.

Write paths check schema compatibility before migration. Each pending migration is rechecked under a write lock, so clients starting together cannot apply the same change twice. The dashboard and doctor use read-only connections. Back up the data directories and run `tierkeep init` in an older project to migrate it.

## Retrieval and undo

Search folds Unicode consistently on capture, edit and query. Each full-text corpus contributes BM25 scores normalized within that corpus. Ranking then applies time decay using the last retrieval time or creation time. Usage tracking is configurable and rate-limited to one bump per half-life. Dashboard reads skip usage updates.

The `context` and `wake` tools allow up to three items per tier and 8,192 bytes of **excerpts** in total. Identifiers, metadata and JSON encoding add to the response size. Unused excerpt budget flows to later tiers. The dashboard overview reads a single set of rows for its statistics, daily counts and five recent previews. The graph caps nodes and edges to bound layout work.

Capture hints and duplicate diagnostics compare normalized token sets with a Jaccard threshold of 0.8. Batch checks use rare-token prefixes to find candidates and still verify the exact score. Very repetitive data can produce many candidate pairs. Suggestions never merge memories automatically.

An edit or deletion saves an undo entry in a separate database. A failed statement rolls back both the live change and its snapshot. Restoring an edit preserves current usage and link endpoints. Deleting a linked memory can leave missing link endpoints. Check `tierkeep lint` after restoration and recreate any links you still need. The [security notes](../SECURITY.md) cover history, backup and crash-recovery limits.

## Verify a change

Run the [development commands](../README.md#development) from a Git checkout. Use a temporary, empty `TIERKEEP_HOME` for manual tests. Source mode skips the user tier when that variable is unset. The installed binary uses its own directory by default.

```sh
bun run dev help
bun run build
bun run build:web
bun audit
cd web
bun audit
```

The test suite creates temporary databases and a loopback listener. The suite and smoke script check the temporary directory and its resolved path before creating fixtures. Both must be outside initialized Tierkeep roots and Git worktrees. Otherwise, a tree-scope write could reach an existing store or initialization could edit an enclosing project's `.gitignore`. Check `TMPDIR` on macOS and Linux or `TEMP` and `TMP` on Windows. The shared preload clears inherited Git variables and disables global and system Git configuration so fixture commands cannot target a developer's index through those settings.

The smoke script builds an isolated install and checks both launchers, version, root discovery, doctor output and dashboard assets. It removes the temporary install even when a check fails. CI defines macOS, Linux and Windows jobs. Some platform-specific tests, including Unix terminal, symlink and Windows short-name checks, run only where supported.

Before publishing, review the staged paths and contents and scan every Git reference intended for publication. `bun run check:privacy` catches files tracked despite the repository's ignore rules. Its scope is the current index. It does not inspect old commits or validate the contents of screenshots.
