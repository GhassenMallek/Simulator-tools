#!/bin/sh
# Removes the Mac-wide network limit that the first version of Simulator Tools
# could set with pf + dummynet. The current version never changes the Mac's
# network; it only affects apps inside the selected simulator.
#
# Must run as root:  sudo sh undo-mac-network.sh
set -u

ANCHOR="com.apple/simulator-tools"
TOKEN_FILE="/var/run/simulator-tools-pf.token"

if [ "$(id -u)" -ne 0 ]; then
  echo "undo-mac-network.sh must run as root (try: sudo sh $0)" >&2
  exit 1
fi

pfctl -q -a "$ANCHOR" -F all >/dev/null 2>&1 || true
dnctl -q pipe delete 6101 >/dev/null 2>&1 || true
dnctl -q pipe delete 6102 >/dev/null 2>&1 || true
if [ -f "$TOKEN_FILE" ]; then
  # Release only our own reference on pf, so a firewall something else turned on stays on.
  pfctl -q -X "$(cat "$TOKEN_FILE")" >/dev/null 2>&1 || true
  rm -f "$TOKEN_FILE"
fi
echo "Mac network limit removed."
