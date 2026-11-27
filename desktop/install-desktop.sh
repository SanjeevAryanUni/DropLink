#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
AUTOSTART_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"

mkdir -p "$APP_DIR"
sed "s|__DROPLINK_DESKTOP_DIR__|$SCRIPT_DIR|g" "$SCRIPT_DIR/DropLink.desktop" > "$APP_DIR/DropLink.desktop"
chmod +x "$SCRIPT_DIR/run.sh"
printf 'Installed %s/DropLink.desktop\n' "$APP_DIR"

if [ "${1:-}" = "--autostart" ]; then
  mkdir -p "$AUTOSTART_DIR"
  cp "$APP_DIR/DropLink.desktop" "$AUTOSTART_DIR/DropLink.desktop"
  printf 'Enabled autostart in %s/DropLink.desktop\n' "$AUTOSTART_DIR"
fi
