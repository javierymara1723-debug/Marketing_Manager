#!/usr/bin/env bash
# One-time setup on the VPS, as root:
#   curl -fsSL https://raw.githubusercontent.com/javierymara1723-debug/marketing_manager/claude/project-thread-9akcdl/deploy/vps/install-autodeploy.sh | bash
# After this, the video server updates itself from GitHub; no more copy-paste installs.
set -euo pipefail
raw="https://raw.githubusercontent.com/javierymara1723-debug/marketing_manager/claude/project-thread-9akcdl/deploy/vps"
command -v git >/dev/null || { DEBIAN_FRONTEND=noninteractive apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git; }
curl -fsS "$raw/marva-autodeploy.sh" -o /usr/local/bin/marva-autodeploy && chmod 755 /usr/local/bin/marva-autodeploy
curl -fsS "$raw/marva-autodeploy.service" -o /etc/systemd/system/marva-autodeploy.service
curl -fsS "$raw/marva-autodeploy.timer" -o /etc/systemd/system/marva-autodeploy.timer
systemctl daemon-reload
systemctl enable --now marva-autodeploy.timer
echo "== first run"
/usr/local/bin/marva-autodeploy || true
echo "== health"; curl -s http://127.0.0.1:8090/health; echo
echo "== done. Auto-deploy is on. Copy the lines from '== first run' down and send them back."
