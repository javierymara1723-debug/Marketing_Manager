#!/usr/bin/env bash
# Routes https://video.marvaroofing.com/v2/* to renderer v2 (127.0.0.1:8090).
# The old renderer keeps every other path. Backs up the Caddyfile and restores it if anything fails.
set -euo pipefail
F=/etc/caddy/Caddyfile
[ -f "$F" ] || { echo "No $F found:"; systemctl cat caddy | grep -i exec || true; exit 1; }
if grep -q "127.0.0.1:8090" "$F"; then echo "== route already present"; else
  B="$F.bak-$(date +%s)"; cp "$F" "$B"
  grep -qE '^[[:space:]]*(https?://)?video\.marvaroofing\.com[^{]*\{' "$F" || { echo "Could not find the video.marvaroofing.com block:"; cat "$F"; exit 1; }
  awk '{print} /^[[:space:]]*(https?:\/\/)?video\.marvaroofing\.com[^{]*\{/ && !d {print "\thandle_path /v2/* {\n\t\trequest_body {\n\t\t\tmax_size 1GB\n\t\t}\n\t\treverse_proxy 127.0.0.1:8090\n\t}"; d=1}' "$B" > "$F"
  if ! caddy validate --config "$F" --adapter caddyfile >/tmp/caddy-validate.log 2>&1; then
    cp "$B" "$F"; echo "== config invalid, restored the backup:"; tail -5 /tmp/caddy-validate.log; exit 1; fi
  systemctl reload caddy
fi
sed -i 's#^PUBLIC_BASE=.*#PUBLIC_BASE=https://video.marvaroofing.com/v2#' /etc/marva-renderer.env
systemctl restart marva-renderer
sleep 3
echo "== new:"; curl -s https://video.marvaroofing.com/v2/health; echo
echo "== old:"; curl -s https://video.marvaroofing.com/health; echo
echo "== done"
