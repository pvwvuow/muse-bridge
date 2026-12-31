#!/bin/sh
# Idempotently install + start the Muse Bridge outbound sender service.
# Canonical unit lives in the workspace (persistent); /etc/systemd/system
# is ephemeral across VM replacement, so the recovery cron re-runs this.
set -eu
SRC=/path/to/muse-bridge/systemd/muse-bridge-sender.service
DST=/etc/systemd/system/muse-bridge-sender.service
if ! cmp -s "$SRC" "$DST" 2>/dev/null; then
  cp "$SRC" "$DST"
  systemctl daemon-reload
fi
systemctl enable muse-bridge-sender.service >/dev/null 2>&1 || true
if systemctl is-active --quiet muse-bridge-sender.service; then
  echo "muse-bridge-sender already active"
else
  systemctl start muse-bridge-sender.service
  echo "muse-bridge-sender started"
fi
systemctl is-active muse-bridge-sender.service
