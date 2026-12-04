#!/usr/bin/env python3
"""Marva renderer v2: turns a clip plan into a vertical 1080x1920 MP4.

Runs on the VPS (video.marvaroofing.com). Standard library + ffmpeg only.

Every request except /health and /out/* must be signed by the app with
HMAC-SHA256 over "METHOD\\nPATH\\nTIME\\nNONCE\\nSHA256(BODY)" using RENDERER_SECRET.
Finished videos stay private until the app calls /jobs/<id>/publish after a
person approves the post; then they get an unguessable public URL.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

W, H, FPS = 1080, 1920, 30
MAX_CLIPS = 12
MAX_TOTAL_SECONDS = 90.0
MAX_CAPTION_CHARS = 120
SIGNATURE_WINDOW = 300  # seconds
ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")


class Config:
    def __init__(self, env=os.environ):
        self.secret = env.get("RENDERER_SECRET", "").encode()
        if len(self.secret) < 32:
            raise SystemExit("RENDERER_SECRET must be at least 32 characters")
        self.data = Path(env.get("DATA_DIR", "/srv/marva-renderer"))
        self.public_base = env.get("PUBLIC_BASE", "https://video.marvaroofing.com").rstrip("/")
        self.port = int(env.get("PORT", "8090"))
        self.max_upload = int(env.get("MAX_UPLOAD_BYTES", str(1024**3)))
        self.font = env.get("FONT_FILE", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf")
        for sub in ("sources", "renders", "out", "tmp"):
            (self.data / sub).mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------- signing

def body_hash(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def sign(secret: bytes, method: str, path: str, ts: str, nonce: str, body: bytes) -> str:
    msg = "\n".join([method.upper(), path, ts, nonce, body_hash(body)]).encode()
    return hmac.new(secret, msg, hashlib.sha256).hexdigest()


class NonceCache:
    """Rejects a replayed request within the signature window."""

    def __init__(self):
        self.seen: dict[str, float] = {}
        self.lock = threading.Lock()

    def use(self, nonce: str, now: float) -> bool:
        with self.lock:
            for k in [k for k, t in self.seen.items() if now - t > SIGNATURE_WINDOW * 2]:
                del self.seen[k]
            if nonce in self.seen:
                return False
            self.seen[nonce] = now
            return True


def verify(secret: bytes, nonces: NonceCache, method: str, path: str, headers, body: bytes, now: float | None = None) -> str | None:
    """Returns None when the request is valid, otherwise the reason."""
    now = time.time() if now is None else now
    ts, nonce, sig = headers.get("X-Marva-Time"), headers.get("X-Marva-Nonce"), headers.get("X-Marva-Signature")
    if not (ts and nonce and sig):
        return "missing signature"
    try:
        if abs(now - int(ts)) > SIGNATURE_WINDOW:
            return "stale request"
    except ValueError:
        return "bad time"
    if not hmac.compare_digest(sign(secret, method, path, ts, nonce, body), sig):
        return "bad signature"
    if not nonces.use(nonce, now):
        return "replayed request"
    return None


# ---------------------------------------------------------------- plans

class PlanError(ValueError):
    pass


def validate_plan(plan: dict, source_exists) -> dict:
    """Checks a clip plan and returns a clean copy. Raises PlanError."""
    clips = plan.get("clips")
    if not isinstance(clips, list) or not 1 <= len(clips) <= MAX_CLIPS:
        raise PlanError(f"A reel needs 1 to {MAX_CLIPS} clips.")
    clean_clips, total = [], 0.0
    for i, c in enumerate(clips):
        sid = c.get("sourceId")
        if not isinstance(sid, str) or not ID_RE.match(sid) or not source_exists(sid):
            raise PlanError(f"Clip {i + 1}: unknown source.")
        try:
            start, end = float(c.get("start", 0)), float(c["end"])
        except (KeyError, TypeError, ValueError):
            raise PlanError(f"Clip {i + 1}: start and end must be numbers.")
        if start < 0 or end - start < 0.5:
            raise PlanError(f"Clip {i + 1}: must be at least half a second.")
        total += end - start
        clean_clips.append({"sourceId": sid, "start": round(start, 3), "end": round(end, 3)})
    if total > MAX_TOTAL_SECONDS:
        raise PlanError(f"The reel is {total:.0f}s; the limit is {MAX_TOTAL_SECONDS:.0f}s.")
    captions = []
    for i, cap in enumerate(plan.get("captions") or []):
        text = str(cap.get("text", "")).strip()
        if not text or len(text) > MAX_CAPTION_CHARS:
            raise PlanError(f"Caption {i + 1}: 1 to {MAX_CAPTION_CHARS} characters.")
        try:
            s, e = float(cap["start"]), float(cap["end"])
        except (KeyError, TypeError, ValueError):
            raise PlanError(f"Caption {i + 1}: start and end must be numbers.")
        if not 0 <= s < e <= total + 0.01:
            raise PlanError(f"Caption {i + 1}: outside the reel.")
        captions.append({"text": text, "start": round(s, 3), "end": round(e, 3)})
    return {"clips": clean_clips, "captions": captions, "duration": round(total, 3)}


def wrap(text: str, width: int = 26) -> str:
    lines, line = [], ""
    for word in text.split():
        if line and len(line) + 1 + len(word) > width:
            lines.append(line)
            line = word
        else:
            line = f"{line} {word}".strip()
    if line:
        lines.append(line)
    return "\n".join(lines)


def build_command(plan: dict, source_path, source_info, caption_files: list[Path], font: str, out: Path) -> list[str]:
    """One ffmpeg call: trim each clip, fit it to 9:16 over a blurred fill, concat, burn captions.
    A photo becomes a still clip of the planned length."""
    has_audio = lambda sid: source_info(sid).get("hasAudio", False)  # noqa: E731
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    for c in plan["clips"]:
        d = str(round(c["end"] - c["start"], 3))
        if source_info(c["sourceId"]).get("isImage"):
            cmd += ["-loop", "1", "-framerate", str(FPS), "-t", d, "-i", str(source_path(c["sourceId"]))]
        else:
            cmd += ["-ss", str(c["start"]), "-t", d, "-i", str(source_path(c["sourceId"]))]
    silent = len(plan["clips"])
    cmd += ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"]
    parts = []
    for i, c in enumerate(plan["clips"]):
        d = round(c["end"] - c["start"], 3)
        parts.append(
            f"[{i}:v]split[a{i}][b{i}];"
            f"[a{i}]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=30:2[bg{i}];"
            f"[b{i}]scale={W}:{H}:force_original_aspect_ratio=decrease[fg{i}];"
            f"[bg{i}][fg{i}]overlay=(W-w)/2:(H-h)/2,fps={FPS},format=yuv420p,setsar=1,trim=duration={d},setpts=PTS-STARTPTS[v{i}]"
        )
        if has_audio(c["sourceId"]):
            parts.append(f"[{i}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=duration={d},asetpts=PTS-STARTPTS[s{i}]")
        else:
            parts.append(f"[{silent}:a]atrim=duration={d},asetpts=PTS-STARTPTS[s{i}]")
    joined = "".join(f"[v{i}][s{i}]" for i in range(len(plan["clips"])))
    parts.append(f"{joined}concat=n={len(plan['clips'])}:v=1:a=1[cv][ca]")
    last = "cv"
    for j, (cap, f) in enumerate(zip(plan["captions"], caption_files)):
        nxt = f"t{j}"
        fontfile = font.replace("\\", "/").replace(":", "\\:")
        textfile = str(f).replace("\\", "/").replace(":", "\\:")
        parts.append(
            f"[{last}]drawtext=fontfile='{fontfile}':textfile='{textfile}':fontsize=64:fontcolor=white:"
            f"line_spacing=12:box=1:boxcolor=black@0.6:boxborderw=24:x=(w-text_w)/2:y=h*0.70:"
            f"enable='between(t,{cap['start']},{cap['end']})'[{nxt}]"
        )
        last = nxt
    cmd += ["-filter_complex", ";".join(parts), "-map", f"[{last}]", "-map", "[ca]"]
    cmd += ["-c:v", "libx264", "-preset", "medium", "-crf", "21", "-profile:v", "high", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-t", str(plan["duration"]), str(out)]
    return cmd


# ---------------------------------------------------------------- media helpers

def probe(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration,format_name",
         "-of", "json", str(path)],
        capture_output=True, text=True, timeout=60,
    )
    if out.returncode != 0:
        raise PlanError("That file is not a readable video or photo.")
    info = json.loads(out.stdout or "{}")
    streams = info.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if not video:
        raise PlanError("No video stream found.")
    fmt = info.get("format", {})
    dur = fmt.get("duration")
    is_image = any(k in fmt.get("format_name", "") for k in ("image2", "_pipe", "png", "webp"))
    return {
        "isImage": is_image,
        "width": video.get("width"),
        "height": video.get("height"),
        "duration": float(dur) if dur not in (None, "N/A") else 0.0,
        "hasAudio": any(s.get("codec_type") == "audio" for s in streams),
    }


def extract_frames(path: Path, duration: float, count: int, tmp: Path) -> list[str]:
    count = max(1, min(count, 12))
    frames = []
    for i in range(count):
        at = duration * (i + 0.5) / count if duration > 0 else 0
        dest = tmp / f"f{i}.jpg"
        subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{at:.3f}", "-i", str(path),
             "-frames:v", "1", "-vf", "scale=768:-2", "-q:v", "4", str(dest)],
            capture_output=True, timeout=60,
        )
        if dest.exists():
            frames.append(base64.b64encode(dest.read_bytes()).decode())
    return frames


# ---------------------------------------------------------------- jobs

class Store:
    def __init__(self, path: Path):
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.lock = threading.Lock()
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, info TEXT NOT NULL, created REAL NOT NULL)"
        )
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, plan TEXT NOT NULL, status TEXT NOT NULL,"
            " error TEXT, public_token TEXT, created REAL NOT NULL, updated REAL NOT NULL)"
        )
        # A restart mid-render leaves "rendering" jobs; put them back in the queue.
        self.db.execute("UPDATE jobs SET status='queued' WHERE status='rendering'")

    def q(self, sql, args=()):
        with self.lock:
            return self.db.execute(sql, args).fetchall()


class Renderer:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.store = Store(cfg.data / "renderer.sqlite3")
        self.wake = threading.Event()

    def source_path(self, sid: str) -> Path:
        return self.cfg.data / "sources" / sid

    def source_info(self, sid: str) -> dict | None:
        rows = self.store.q("SELECT info FROM sources WHERE id=?", (sid,))
        return json.loads(rows[0][0]) if rows else None

    def add_source(self, tmp_file: Path) -> dict:
        info = probe(tmp_file)
        sid = secrets.token_urlsafe(18)
        shutil.move(str(tmp_file), self.source_path(sid))
        self.store.q("INSERT INTO sources VALUES (?,?,?)", (sid, json.dumps(info), time.time()))
        return {"sourceId": sid, **info}

    def submit(self, plan: dict) -> str:
        clean = validate_plan(plan, lambda s: self.source_info(s) is not None)
        for c in clean["clips"]:
            info = self.source_info(c["sourceId"])
            if not info.get("isImage") and c["end"] > info["duration"] + 0.05:
                raise PlanError("A clip runs past the end of its video.")
        jid = secrets.token_urlsafe(18)
        now = time.time()
        self.store.q("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)", (jid, json.dumps(clean), "queued", None, None, now, now))
        self.wake.set()
        return jid

    def job(self, jid: str) -> dict | None:
        rows = self.store.q("SELECT status, error, public_token, plan FROM jobs WHERE id=?", (jid,))
        if not rows:
            return None
        status, error, token, plan = rows[0]
        return {
            "jobId": jid,
            "status": status,
            "error": error,
            "duration": json.loads(plan)["duration"],
            "publicUrl": f"{self.cfg.public_base}/out/{token}.mp4" if token else None,
        }

    def publish_photo(self, sid: str) -> str:
        """After approval: a clean JPEG copy (resized, no EXIF/GPS) at a random public URL."""
        info = self.source_info(sid)
        if not info or not info.get("isImage"):
            raise PlanError("Only a photo source can be published this way.")
        token = secrets.token_hex(16)
        dest = self.cfg.data / "out" / f"{token}.jpg"
        res = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(self.source_path(sid)),
             "-vf", "scale='min(2048,iw)':-2", "-map_metadata", "-1", "-q:v", "3", "-frames:v", "1", str(dest)],
            capture_output=True, text=True, timeout=120,
        )
        if res.returncode != 0 or not dest.exists():
            raise PlanError("Could not prepare the photo.")
        return f"{self.cfg.public_base}/out/{token}.jpg"

    def render_path(self, jid: str) -> Path:
        return self.cfg.data / "renders" / f"{jid}.mp4"

    def publish(self, jid: str) -> str:
        j = self.job(jid)
        if not j or j["status"] != "done":
            raise PlanError("Only a finished video can be published.")
        if j["publicUrl"]:
            return j["publicUrl"]
        token = secrets.token_hex(16)  # 128 bits
        shutil.copyfile(self.render_path(jid), self.cfg.data / "out" / f"{token}.mp4")
        self.store.q("UPDATE jobs SET public_token=?, updated=? WHERE id=?", (token, time.time(), jid))
        return f"{self.cfg.public_base}/out/{token}.mp4"

    def run_one(self) -> bool:
        rows = self.store.q("SELECT id, plan FROM jobs WHERE status='queued' ORDER BY created LIMIT 1")
        if not rows:
            return False
        jid, plan = rows[0][0], json.loads(rows[0][1])
        self.store.q("UPDATE jobs SET status='rendering', updated=? WHERE id=?", (time.time(), jid))
        try:
            with tempfile.TemporaryDirectory(dir=self.cfg.data / "tmp") as td:
                caption_files = []
                for i, cap in enumerate(plan["captions"]):
                    f = Path(td) / f"cap{i}.txt"
                    f.write_text(wrap(cap["text"]), encoding="utf-8")
                    caption_files.append(f)
                out = Path(td) / "out.mp4"
                cmd = build_command(
                    plan, self.source_path, self.source_info, caption_files, self.cfg.font, out
                )
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
                if res.returncode != 0 or not out.exists():
                    raise RuntimeError((res.stderr or "ffmpeg failed").strip()[-800:])
                shutil.move(str(out), self.render_path(jid))
            self.store.q("UPDATE jobs SET status='done', updated=? WHERE id=?", (time.time(), jid))
        except Exception as e:  # noqa: BLE001 - every failure is recorded on the job
            self.store.q("UPDATE jobs SET status='failed', error=?, updated=? WHERE id=?", (str(e)[:1000], time.time(), jid))
        return True

    def worker(self):
        while True:
            if not self.run_one():
                self.wake.wait(5)
                self.wake.clear()


# ---------------------------------------------------------------- HTTP

def make_handler(r: Renderer, nonces: NonceCache):
    class Handler(BaseHTTPRequestHandler):
        server_version = "MarvaRenderer/2"

        def log_message(self, fmt, *args):  # keep logs short; never log bodies
            print(f"{self.command} {self.path.split('?')[0]} {args[1] if len(args) > 1 else ''}", flush=True)

        def send_json(self, code: int, data: dict):
            body = json.dumps(data).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def send_file(self, path: Path):
            if not path.is_file():
                return self.send_json(404, {"error": "not found"})
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg" if path.suffix == ".jpg" else "video/mp4")
            self.send_header("Content-Length", str(path.stat().st_size))
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
            self.end_headers()
            try:
                with path.open("rb") as f:
                    shutil.copyfileobj(f, self.wfile)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the client stopped reading

        def send_photo(self, path: Path):
            res = subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(path), "-vf", "scale='min(1080,iw)':-2",
                 "-map_metadata", "-1", "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "pipe:1"],
                capture_output=True, timeout=60,
            )
            if res.returncode != 0:
                return self.send_json(500, {"error": "could not read photo"})
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(res.stdout)))
            self.end_headers()
            self.wfile.write(res.stdout)

        def authed(self, body: bytes) -> bool:
            reason = verify(r.cfg.secret, nonces, self.command, self.path, self.headers, body)
            if reason:
                self.send_json(401, {"error": reason})
                return False
            return True

        def read_body(self, limit: int) -> bytes | None:
            n = int(self.headers.get("Content-Length") or 0)
            if n > limit:
                self.send_json(413, {"error": "too large"})
                return None
            return self.rfile.read(n) if n else b""

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/health":
                return self.send_json(200, {"ok": True, "version": 2})
            m = re.fullmatch(r"/out/([0-9a-f]{32})\.(mp4|jpg)", path)
            if m:
                return self.send_file(r.cfg.data / "out" / f"{m.group(1)}.{m.group(2)}")
            if not self.authed(b""):
                return
            m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})", path)
            if m:
                j = r.job(m.group(1))
                return self.send_json(200, j) if j else self.send_json(404, {"error": "no such job"})
            m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})/preview", path)
            if m:
                return self.send_file(r.render_path(m.group(1)))
            m = re.fullmatch(r"/sources/([A-Za-z0-9_-]{16,64})/preview", path)
            if m and (r.source_info(m.group(1)) or {}).get("isImage"):
                return self.send_photo(r.source_path(m.group(1)))
            self.send_json(404, {"error": "not found"})

        def do_PUT(self):
            if self.path != "/sources":
                return self.send_json(404, {"error": "not found"})
            # Uploads are large: sign the headers only, and check the body hash
            # the app sends in X-Marva-Body-Sha256 after streaming to disk.
            declared = self.headers.get("X-Marva-Body-Sha256", "")
            if not self.authed(declared.encode()):
                return
            n = int(self.headers.get("Content-Length") or 0)
            if not 0 < n <= r.cfg.max_upload:
                return self.send_json(413, {"error": "missing or too large"})
            fd, tmp = tempfile.mkstemp(dir=r.cfg.data / "tmp")
            h = hashlib.sha256()
            try:
                with os.fdopen(fd, "wb") as f:
                    left = n
                    while left:
                        chunk = self.rfile.read(min(1 << 20, left))
                        if not chunk:
                            break
                        h.update(chunk)
                        f.write(chunk)
                        left -= len(chunk)
                if left or not hmac.compare_digest(h.hexdigest(), declared):
                    return self.send_json(400, {"error": "upload incomplete or corrupted"})
                return self.send_json(201, r.add_source(Path(tmp)))
            except PlanError as e:
                return self.send_json(422, {"error": str(e)})
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)

        def do_POST(self):
            body = self.read_body(1 << 20)
            if body is None or not self.authed(body):
                return
            try:
                data = json.loads(body or b"{}")
                if self.path == "/frames":
                    sid = str(data.get("sourceId", ""))
                    info = r.source_info(sid) if ID_RE.match(sid) else None
                    if not info:
                        return self.send_json(404, {"error": "no such source"})
                    with tempfile.TemporaryDirectory(dir=r.cfg.data / "tmp") as td:
                        frames = extract_frames(r.source_path(sid), info["duration"], int(data.get("count", 8)), Path(td))
                    return self.send_json(200, {"frames": frames})
                if self.path == "/jobs":
                    return self.send_json(202, {"jobId": r.submit(data)})
                m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})/publish", self.path)
                if m:
                    return self.send_json(200, {"publicUrl": r.publish(m.group(1))})
                m = re.fullmatch(r"/sources/([A-Za-z0-9_-]{16,64})/publish", self.path)
                if m:
                    return self.send_json(200, {"publicUrl": r.publish_photo(m.group(1))})
                self.send_json(404, {"error": "not found"})
            except (PlanError, json.JSONDecodeError) as e:
                self.send_json(422, {"error": str(e)})

    return Handler


def main():
    cfg = Config()
    r = Renderer(cfg)
    threading.Thread(target=r.worker, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", cfg.port), make_handler(r, NonceCache()))
    print(f"Marva renderer v2 on 127.0.0.1:{cfg.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
