#!/bin/sh
# Keep the bridge log bounded. Run periodically by the logrotate LaunchAgent
# (see launchd/); safe to run by hand.
#
# Uses copy-then-truncate rather than rename: launchd holds the log open via
# StandardOutPath, so renaming it would leave the bridge writing to an
# unreachable inode and the new file permanently empty. Truncating in place
# keeps the same file descriptor valid — the writer just continues at offset 0.
set -eu

LOG="${1:-$HOME/Library/Logs/whatsapp-claude-bridge.log}"
MAX_BYTES="${MAX_BYTES:-5242880}" # 5 MiB

[ -f "$LOG" ] || exit 0

size=$(stat -f%z "$LOG" 2>/dev/null || echo 0)
[ "$size" -gt "$MAX_BYTES" ] || exit 0

# One previous generation is kept; the next rotation overwrites it, so disk use
# stays bounded at roughly 2 × MAX_BYTES.
cp "$LOG" "$LOG.1"
: >"$LOG"
echo "$(date '+%Y-%m-%dT%H:%M:%S') log rotated at ${size} bytes (previous kept as $(basename "$LOG").1)" >>"$LOG"
