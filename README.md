# Tierkeep

[![CI](https://github.com/elitd123/Tierkeep/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/elitd123/Tierkeep/actions/workflows/ci.yml)

**Remember a project decision once and find it again in the terminal or your coding agent.** Tierkeep stores notes in local SQLite databases. You choose which projects can find each note.

[Install with your agent](#install-with-your-agent) · [Install manually](#install-from-source)

| Scope | Example | Where it appears |
| --- | --- | --- |
| `repo` | “Run the billing tests with Bun.” | This project |
| `tree` | “These services share a local database.” | Projects under an initialized parent directory |
| `user` | “I prefer small pull requests.” | Every project using this data home |

Reads start in the current project, continue through initialized parents, and finish in the user store. Each write goes to one store. Search uses SQLite FTS5 with BM25 ranking and time decay. You can use the CLI offline without a background service, a model, or a cloud account.

![Tierkeep dashboard overview with sample memory counts, scope distribution and recent captures](docs/screenshots/view-overview.png)

## Install with your agent

Open the project you want Tierkeep to remember, then paste this prompt into your coding agent. It creates a local `.tierkeep/` store and updates the selected agent's global instructions and MCP configuration.

```text
Set up Tierkeep for the project I have open and connect it to this agent.

1. Check `tierkeep --version`. If Tierkeep is missing, check for Git and Bun,
   clone https://github.com/elitd123/Tierkeep.git outside my project, and run
   `bun --no-env-file scripts/install.ts` in the clone. Make sure `tierkeep`
   is on PATH.
2. Return to my original project root and run `tierkeep init`.
3. Run `tierkeep adopt <name>` for this agent only. Replace <name> with
   codex, claude, pi, vibe, or devin. Never omit the name. Ask me if unsure.
4. Run `tierkeep doctor` and check this agent's MCP list for Tierkeep.
   Tell me what changed and whether I need to restart or finish any steps.
```

## Install from source

This is a **source beta**. Start with Git and [Bun](https://bun.sh). The build uses Bun 1.3.14 in CI. The same installer runs on macOS, Linux and Windows.

```sh
git clone https://github.com/elitd123/Tierkeep.git
cd Tierkeep
bun --no-env-file scripts/install.ts
```

The installer builds the CLI and dashboard in the checkout. It installs the binary in `~/.local/share/tierkeep` and creates `tierkeep` and `tkeep` launchers in `~/.local/bin`. Add that directory to your path.

- On macOS or Linux, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile.
- On Windows, add `%USERPROFILE%\.local\bin` to your user Path and reopen the terminal.

Use `--alias tk` to choose a different short name or `--no-alias` to skip it. The installer refuses to overwrite an unrelated launcher. Set `TIERKEEP_PREFIX` to relocate the installation or `TIERKEEP_HOME` to keep user data in a separate, writable directory.

## Try it in a project

Run these commands from the project you want to remember.

```sh
tierkeep --version
tierkeep init
tierkeep remember decision "Use UTC for invoice dates" --scope repo
tierkeep search "invoice dates"
tierkeep context "time zones"
tierkeep doctor
tierkeep serve --no-home
```

Open the loopback address that `serve` prints. Press `Ctrl+C` to stop it. The dashboard reads local data without updating usage counters. `--no-home` excludes the user tier. For a disposable demo on macOS or Linux, run `sh scripts/demo.sh` from the checkout after installing.

The CLI defaults to `repo`. A `tree` write goes to the nearest initialized parent. If none exists, the CLI reports that it stored the note in `repo` instead. An uninitialized Git project cannot silently write repo notes into a shared parent. Initialize each project you want to use.

## Connect an agent

Tierkeep exposes five tools over MCP stdio. The `remember` tool requires an explicit scope. `search` returns ranked hits, `context` returns a bounded set of excerpts, and `wake` returns recent decisions and standing user preferences or open questions. `update` edits the body of a memory.

For Pi, run the following in a trusted project.

```sh
tierkeep adopt pi
pi mcp list
```

The first command adds Tierkeep instructions to the global Pi profile and registers the installed binary. The second should report five tools. Use `tierkeep adopt <harness> --no-mcp` for instructions only. Running `tierkeep adopt` without a harness targets **all** supported profiles, including the home instruction file.

For other clients, see [agent setup](docs/harness-instruction.md) and the [portable agent skill](skill/SKILL.md). If a server starts outside the intended project, pass the initialized project directory as `root`. Use the actual binary path when configuring stdio manually.

```json
{
  "mcpServers": {
    "tierkeep": {
      "command": "/absolute/path/to/tierkeep",
      "args": ["mcp"]
    }
  }
}
```

## Inspect and maintain memory

| Command | What it does |
| --- | --- |
| `tierkeep root`, `tierkeep doctor` | Show the selected root and check storage, migrations, Git protection and agent setup. |
| `tierkeep remember <kind> "<text>" --scope repo` | Save a decision, solution, fact, preference, question or interest. |
| `tierkeep list --cascade` | Browse this project's scopes. Interactive `list` also shows registered projects by default. Use `--plain` or `--json` for scripts. |
| `tierkeep show <id>` | Read a memory by ID or unique prefix. |
| `tierkeep link <from> <to>`, `tierkeep unlink <link-id>` | Connect two memories in one store or remove a link. |
| `tierkeep ingest <path>` | Capture a file's resolved path, SHA-256 digest and first 4 KiB for search. |
| `tierkeep stats --json`, `tierkeep lint` | Check scope choices, duplicates, open questions, stale notes and broken links. |
| `tierkeep forget <id>`, `tierkeep trash` | Move a memory or ingested source to trash and inspect recoverable entries. |
| `tierkeep restore <id>`, `tierkeep log <id>` | Restore the last deleted or replaced version, or inspect a memory's saved history. |
| `tierkeep purge <id> --yes` | Remove a trash entry and matching saved history from the current home. A live memory stays live. |
| `tierkeep export --jsonl` | Stream an export. Use `--tier`, `--since` or `--no-home` to narrow it. |
| `tierkeep export --markdown --out DIR` | Write a one-way Markdown export to an empty directory. Keep it outside version control. |
| `tierkeep serve --port 0` | Start the read-only dashboard on an available loopback port. |
| `tierkeep help` | Show all commands and exit codes. |

<details>
<summary>Explore memories and links in the dashboard</summary>

![Searchable memory index with sample notes](docs/screenshots/view-memories.png)

![Graph of related sample memories](docs/screenshots/view-graph.png)

</details>

## Privacy and backups

**Stores and exports contain plaintext. Keep secrets out of Tierkeep.** An agent can send retrieved content to its model provider. A scope controls ordinary retrieval. It does not isolate different users or prevent another process with access to the files from reading them.

- A project stores data in `.tierkeep/`. In Git projects, `init` checks effective ignore rules before creating a store. If you initialize Git later, run `tierkeep init` again and check `tierkeep doctor`.
- The data home defaults to the binary directory. It contains `home.sqlite`, `tierkeep.config.json`, a registry of initialized roots and saved versions from **all scopes**. Set `TIERKEEP_HOME` outside source control to relocate it.
- Deleted data and the previous version of edited memories live in `trash.sqlite` beside each store. MCP has no tools for trash or history. `purge` cannot erase old exports, filesystem snapshots, backups or copies in other homes.
- Stop Tierkeep processes before copying the complete home and each project's `.tierkeep/` directory for backup. Include SQLite sidecar files. An export alone cannot restore the complete store.

Read the [security notes](SECURITY.md) before sharing a machine or enabling hooks.

## Updates and removal

**Upgrading from 0.2.x**? Back up the stores before running the new version. Run `tierkeep init` in each existing root, including initialized parent directories, then run `tierkeep doctor`. Reinitializing keeps the root ID and applies pending migrations. Review any warnings about old file permissions. An older binary can reject an upgraded database.

```sh
tierkeep update --check
tierkeep update
```

The CLI checks the source repository's `main` branch. It tries a saved checkout origin first, then the official repository. An archive install uses the official repository. Set `TIERKEEP_UPDATE_SOURCE_URL` to restrict updates to one trusted source. An update builds locally, verifies the version, stages the files and replaces the binary and dashboard. Restart running MCP servers and dashboards afterwards. Automatic checks are off by default. Set `TIERKEEP_UPDATE_CHECK=1` to enable a cached daily check in the greeting and dashboard.

To uninstall, back up your data, remove the launchers you installed, and remove the binary and its `web` directory. The default install directory may contain your user data. Remove any agent registrations or instruction blocks you enabled separately.

## Development

```sh
bun install --frozen-lockfile
bun install --cwd web --frozen-lockfile
bun run check:privacy
bun run typecheck
bun run typecheck:web
bun run lint
bun run test
bun scripts/smoke.ts
```

See [architecture and verification](docs/architecture.md) for the storage model, trust boundaries and development workflow. Tierkeep is available under the [MIT license](LICENSE).
