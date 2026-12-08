#!/usr/bin/env bash
# Marva VPS auto-deploy: keeps the video server (renderer v2) in step with GitHub.
# Runs every 5 minutes from marva-autodeploy.timer. It only ever installs a commit of the
# deploy branch whose GitHub "renderer" tests passed, checks the new renderer answers
# /health, and puts the previous one back if it does not. Nothing is pushed to the VPS by hand.
set -euo pipefail
REPO="javierymara1723-debug/marketing_manager"
BRANCH="claude/project-thread-9akcdl"
APP=/opt/marva-renderer
STATE=/var/lib/marva-autodeploy
mkdir -p "$STATE"
exec 9>"$STATE/lock"; flock -n 9 || exit 0
log() { echo "[marva-autodeploy] $*"; }

sha=$(git ls-remote "https://github.com/$REPO.git" "refs/heads/$BRANCH" | cut -f1)
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { log "could not read $BRANCH from GitHub"; exit 0; }
[[ "$(cat "$STATE/deployed" 2>/dev/null)" == "$sha" ]] && exit 0
[[ "$(cat "$STATE/waiting" 2>/dev/null)" == "$sha failed" ]] && exit 0   # tried and rolled back; wait for a fix

# Only deploy when GitHub's renderer tests passed on this exact commit.
runs=$(curl -fsS -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/$REPO/commits/$sha/check-runs?check_name=renderer" || true)
concl=$(printf '%s' "$runs" | python3 -c 'import json,sys
try: r=json.load(sys.stdin).get("check_runs",[])
except Exception: r=[]
print(r[0].get("conclusion") or r[0].get("status") if r else "none")')
if [[ "$concl" != "success" ]]; then
  [[ "$(cat "$STATE/waiting" 2>/dev/null)" == "$sha $concl" ]] || log "waiting on ${sha:0:7}: renderer tests are '$concl'"
  echo "$sha $concl" > "$STATE/waiting"; exit 0
fi

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
raw="https://raw.githubusercontent.com/$REPO/$sha"
for f in renderer/renderer.py renderer/marva-renderer.service deploy/vps/marva-autodeploy.sh deploy/vps/marva-autodeploy.service deploy/vps/marva-autodeploy.timer; do
  curl -fsS "$raw/$f" -o "$tmp/$(basename "$f")"
done
python3 -m py_compile "$tmp/renderer.py"

changed=0
cmp -s "$tmp/renderer.py" "$APP/renderer.py" || changed=1
cmp -s "$tmp/marva-renderer.service" /etc/systemd/system/marva-renderer.service || changed=1
if (( changed )) && pgrep -u marva-renderer ffmpeg >/dev/null; then
  log "a video is rendering; will update ${sha:0:7} on the next run"; exit 0
fi
if (( changed )); then
  cp -a "$APP/renderer.py" "$APP/renderer.py.prev" 2>/dev/null || true
  cp -a /etc/systemd/system/marva-renderer.service "$STATE/marva-renderer.service.prev" 2>/dev/null || true
  install -m 644 "$tmp/renderer.py" "$APP/renderer.py"
  install -m 644 "$tmp/marva-renderer.service" /etc/systemd/system/marva-renderer.service
fi
echo "$sha" > "$APP/COMMIT"; chmod 644 "$APP/COMMIT"
if (( changed )); then systemctl daemon-reload; systemctl restart marva-renderer; fi

ok=0
for _ in $(seq 1 15); do
  sleep 2
  if curl -fsS http://127.0.0.1:8090/health | grep -q "$sha"; then ok=1; break; fi
done
if (( ! ok )); then
  log "renderer did not come back on ${sha:0:7}; putting the previous one back"
  [[ -f "$APP/renderer.py.prev" ]] && cp -a "$APP/renderer.py.prev" "$APP/renderer.py"
  [[ -f "$STATE/marva-renderer.service.prev" ]] && cp -a "$STATE/marva-renderer.service.prev" /etc/systemd/system/marva-renderer.service
  cat "$STATE/deployed" > "$APP/COMMIT" 2>/dev/null || echo manual > "$APP/COMMIT"
  systemctl daemon-reload; systemctl restart marva-renderer
  echo "$sha failed" > "$STATE/waiting"
  exit 1
fi

# Keep this updater itself in step with GitHub too (used from the next run).
install -m 755 "$tmp/marva-autodeploy.sh" /usr/local/bin/marva-autodeploy
for u in marva-autodeploy.service marva-autodeploy.timer; do
  cmp -s "$tmp/$u" "/etc/systemd/system/$u" || { install -m 644 "$tmp/$u" "/etc/systemd/system/$u"; systemctl daemon-reload; }
done
echo "$sha" > "$STATE/deployed"; rm -f "$STATE/waiting"
log "deployed ${sha:0:7} (renderer $([[ $changed == 1 ]] && echo updated || echo unchanged))"
