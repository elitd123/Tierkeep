#!/bin/sh
set -eu

DEMO=$(mktemp -d "${TMPDIR:-/tmp}/tierkeep-demo.XXXXXX")
export TIERKEEP_HOME="$DEMO/home"
mkdir -p "$TIERKEEP_HOME"
tierkeep init "$DEMO/work"
tierkeep init "$DEMO/work/project"
tierkeep init "$DEMO/peer"

(
  CDPATH='' cd -- "$DEMO/work/project"
  tierkeep remember fact 'tierkeepdemo project uses port 8080' --scope repo
  tierkeep remember solution 'tierkeepdemo portfolio uses a shared lint config' --scope tree
  tierkeep remember preference 'tierkeepdemo prefer short summaries' --scope user
  printf '\nProject search (repo, tree, user):\n'
  tierkeep search tierkeepdemo
)
(
  CDPATH='' cd -- "$DEMO/peer"
  printf '\nSeparate project search (user only):\n'
  tierkeep search tierkeepdemo
)
printf '\nDemo data: %s\n' "$DEMO"
