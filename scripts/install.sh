#!/bin/sh
# Thin POSIX shim — the installer itself is cross-platform TypeScript, so
# Windows users run the same code directly with bun --no-env-file scripts/install.ts.
exec bun --no-env-file "$(dirname -- "$0")/install.ts" "$@"
