#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$SCRIPT_DIR"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/droplink"
LOG_FILE="$LOG_DIR/desktop.log"
mkdir -p "$LOG_DIR"
: > "$LOG_FILE"
printf '[DropLink launcher] Started at %s\n' "$(date --iso-8601=seconds 2>/dev/null || date)" >> "$LOG_FILE"

ELECTRON_BIN="./node_modules/electron/dist/electron"
EXTRA_FLAGS=""
if [ "${DROPLINK_DISABLE_GPU:-0}" = "1" ]; then
  EXTRA_FLAGS="--disable-gpu"
fi

START_EPOCH=$(date +%s)
if "$ELECTRON_BIN" $EXTRA_FLAGS . >> "$LOG_FILE" 2>&1; then
  STATUS=0
else
  STATUS=$?
fi
END_EPOCH=$(date +%s)
ELAPSED=$((END_EPOCH - START_EPOCH))

# If GPU acceleration crashed immediately on startup, automatically fall back once to software rendering.
if [ "$STATUS" -ne 0 ] && [ -z "$EXTRA_FLAGS" ] && [ "$ELAPSED" -lt 6 ]; then
  printf '[DropLink launcher] Immediate GPU exit (%s); retrying with --disable-gpu\n' "$STATUS" >> "$LOG_FILE"
  if "$ELECTRON_BIN" --disable-gpu . >> "$LOG_FILE" 2>&1; then
    STATUS=0
  else
    STATUS=$?
  fi
fi

printf '[DropLink launcher] Electron exited with status %s at %s\n' "$STATUS" "$(date --iso-8601=seconds 2>/dev/null || date)" >> "$LOG_FILE"
if command -v notify-send >/dev/null 2>&1; then
  if [ "$STATUS" -ne 0 ]; then
    notify-send --urgency=critical "DropLink did not open" "Startup details are in $LOG_FILE"
  fi
fi
exit "$STATUS"
