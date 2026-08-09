#!/bin/sh
# Render and install the launchd agent(s) that keep the bridge running.
#
# Every value is derived from the environment this script actually runs in —
# there is nothing to type and nothing to get wrong. Run it again after moving
# the repo or upgrading node; it just re-renders and re-installs in place.
#
# Usage:
#   sh scripts/install-launchd.sh                # install the bridge agent
#   sh scripts/install-launchd.sh --logrotate     # install the log-rotate agent
#   sh scripts/install-launchd.sh --print         # render to stdout, install nothing
#   sh scripts/install-launchd.sh --uninstall     # boot out and remove
#   sh scripts/install-launchd.sh --force         # overwrite an existing plist
#
# LAUNCHD_LABEL overrides the default label (local.whatsapp-claude-bridge).
set -eu

MODE=bridge
ACTION=install
FORCE=

for arg in "$@"; do
  case "$arg" in
    --logrotate) MODE=logrotate ;;
    --print) ACTION=print ;;
    --uninstall) ACTION=uninstall ;;
    --force) FORCE=1 ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

REPO=$(cd "$(dirname "$0")/.." && pwd)
NODE=$(command -v node) || { echo "node not found on PATH" >&2; exit 1; }
LABEL="${LAUNCHD_LABEL:-local.whatsapp-claude-bridge}"
LOG="$HOME/Library/Logs/whatsapp-claude-bridge.log"
BRIDGE_PATH="$HOME/.local/bin:$(dirname "$NODE"):/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

if [ "$MODE" = logrotate ]; then
  TEMPLATE="$REPO/launchd/whatsapp-claude-bridge-logrotate.plist.template"
  DEST="$HOME/Library/LaunchAgents/${LABEL}-logrotate.plist"
  FULL_LABEL="${LABEL}-logrotate"
else
  TEMPLATE="$REPO/launchd/whatsapp-claude-bridge.plist.template"
  DEST="$HOME/Library/LaunchAgents/${LABEL}.plist"
  FULL_LABEL="$LABEL"
fi

render() {
  sed \
    -e "s|__LABEL__|$LABEL|g" \
    -e "s|__NODE__|$NODE|g" \
    -e "s|__REPO__|$REPO|g" \
    -e "s|__HOME__|$HOME|g" \
    -e "s|__PATH__|$BRIDGE_PATH|g" \
    -e "s|__LOG__|$LOG|g" \
    "$TEMPLATE"
}

if [ "$ACTION" = print ]; then
  render
  exit 0
fi

if [ "$ACTION" = uninstall ]; then
  launchctl bootout "gui/$(id -u)/$FULL_LABEL" 2>/dev/null || true
  rm -f "$DEST"
  echo "uninstalled $FULL_LABEL ($DEST)"
  exit 0
fi

if [ -e "$DEST" ] && [ -z "$FORCE" ]; then
  echo "$DEST already exists — pass --force to overwrite" >&2
  exit 1
fi

mkdir -p "$(dirname "$DEST")"
render >"$DEST"
launchctl bootout "gui/$(id -u)/$FULL_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DEST"
echo "installed and started $FULL_LABEL ($DEST)"
