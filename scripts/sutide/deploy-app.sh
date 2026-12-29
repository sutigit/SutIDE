#!/bin/bash
# Gives SutIDE.app a new build without touching the copy that is running.
#
# `npm run build:electron` writes into examples/electron/lib. If SutIDE.app ran from
# there, a build would swap the files under an open window, and a reload or a launch
# during the build gets a blank, stuck window. So the app runs from a snapshot:
# examples/electron/.live/<time>/, and .live/current points at the newest one. This
# script takes that snapshot (APFS clones: instant, no extra disk space) and moves
# `current`. An open SutIDE keeps its own snapshot until it quits; the next launch
# gets the new one. The three newest snapshots are kept.
#
# Usage: scripts/sutide/deploy-app.sh   (after npm run build:electron)
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)/examples/electron"
LIVE="$APP_DIR/.live"
[ -f "$APP_DIR/lib/backend/electron-main.js" ] || { echo "SutIDE desktop is not built. Run: npm run build:electron"; exit 1; }

STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$LIVE/$STAMP"
cp -Rc "$APP_DIR/lib" "$APP_DIR/package.json" "$APP_DIR/resources" "$LIVE/$STAMP/"
ln -sfn "$STAMP" "$LIVE/current.tmp" && mv -fh "$LIVE/current.tmp" "$LIVE/current"

# keep the three newest snapshots
ls -1d "$LIVE"/2*/ 2>/dev/null | sort -r | tail -n +4 | while read -r old; do rm -rf "$old"; done
echo "SutIDE.app will start $STAMP on its next launch"
