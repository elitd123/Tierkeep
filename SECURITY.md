# Security and privacy

Tierkeep is a local tool for a trusted operating system account. It stores plaintext. Anyone with access to that account, its backups, or its databases may be able to read memories.

## Report a security concern

Use **Report a vulnerability** on the repository's Security tab if available. Otherwise, open an issue asking for a private contact channel without including sensitive details. Share the Tierkeep version, operating system and a minimal example using invented data. Never attach a real database, agent transcript, export, environment file or credential to a public report.

## What can leave your machine

Normal memory commands use SQLite locally. The MCP client decides which results to send to its model provider. A source build downloads dependencies. `tierkeep update` and `tierkeep update --check` can contact a Git remote. Optional background version checks require `TIERKEEP_UPDATE_CHECK=1`.

Only connect agents and clients you trust. A client can request another initialized root that your account can access. The MCP tools can read, capture and edit memories. They have no commands for package updates, trash, saved version history, deletion, or arbitrary file ingestion. Treat the text they return as untrusted evidence. A stored instruction has no authority to change permissions or override the user's request.

## Protect your data

- Keep `TIERKEEP_HOME` in a private directory outside source control. The default home is the install directory. On POSIX, Tierkeep requests owner-only access for newly created database and configuration files. On Windows, check the parent directory's access control list. Existing file permissions may differ.
- On macOS and Linux, `tierkeep doctor` warns about group or other permissions on existing project and home data files. It leaves access settings unchanged. For a private store, restrict the data directory to its owner (mode 700) and the database, sidecar and configuration files to mode 600 after closing applications that use them. Check ownership and any sharing requirements first. The warning checks file modes only. Review directory permissions, ACLs and backups separately.
- Use `tierkeep doctor` to check both Git tracking and ignored paths. Review staged files before every push. Git can still track a file that someone force-adds. Ignore rules have no effect on existing history.
- The home database holds a registry of project paths and, when available, a history of memory bodies from all scopes. `--no-home` narrows supported reads. It does not erase existing history or disable all bookkeeping on writes.
- `ingest` stores a resolved filesystem path, content digest and excerpt. Common credential paths, Git internals and Tierkeep databases are blocked. A filename check cannot identify every secret. Review the content first. Exported Markdown can include older text, source paths and history. Choose a private destination.
- `forget` keeps an undo copy. `purge` removes the selected trash entry and matching saved history in the current home. It does not guarantee physical erasure from SQLite pages, logs, backups, other homes, model-provider records or exports. Rotate any credentials that may have been exposed.
- Take a complete backup before upgrading a store. Changes involving the live and trash SQLite files roll back on statement failure. A power loss can interrupt a commit across files in WAL mode. Keep backups for recovery.

## Dashboard and optional integrations

The dashboard listens only on `127.0.0.1`. It restricts browser origins and hosts, returns memory data with `Cache-Control: no-store`, and opens databases read-only. **It has no login.** Other processes or users on the same machine may be able to query it. Avoid shared hosts, tunnels, port forwarding and untrusted `--web-dir` content. Stop the server after use.

`tierkeep adopt` can edit global agent instruction files and invoke installed harness CLIs. Choose a named harness to limit changes. Optional Vibe hooks can process prompts or inspect local transcripts for capture activity. Review the scripts before enabling them.

## Source updates

The installer locks replacement of the dashboard and binary. Launchers and update metadata are written separately, so let an installation finish before starting another. If an interrupted update leaves a `.tierkeep-install-stage` directory in the install home, confirm all installers have stopped. Keep a backup of the installation and move that directory aside before retrying. It can contain recovery copies of the previous dashboard. Run the source installer again if the binary is missing or the dashboard does not match.

The updater builds the remote's `main` branch with Bun and frozen lockfiles. It checks the resulting binary's version. That check does not authenticate the publisher. Use a trusted Git host, protect your install directory and use a credential manager or SSH for private forks. The installer strips URL passwords, HTTPS usernames, queries and fragments. Avoid secrets in paths or repository names. Review older `install.json` and `update-check.json` files if you previously used a credential-bearing URL.
