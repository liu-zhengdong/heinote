#!/bin/sh
# UC-32 bootstrap: run the updated Go runtime under DATA_DIR/current when it
# exists and is executable, else the built-in image binary.
set -eu

DATA_DIR="${DATA_DIR:-/app/data}"
CANDIDATE="$DATA_DIR/current"

if [ -L "$CANDIDATE" ] && [ -x "$CANDIDATE/heinote-server" ] && "$CANDIDATE/heinote-server" --version >/dev/null 2>&1; then
  cd "$CANDIDATE"
  exec ./heinote-server "$@"
fi

cd /app
exec /app/heinote-server "$@"
