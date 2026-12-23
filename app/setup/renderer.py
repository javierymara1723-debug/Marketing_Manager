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


def deployed_commit() -> str:
    """GitHub commit the VPS auto-deploy installed (deploy/vps/marva-autodeploy.sh), or "manual"."""
    try:
        return (Path(__file__).resolve().parent / "COMMIT").read_text().strip()[:40] or "manual"
    except OSError:
        return "manual"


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
    fmt = info.get("format", {})
    dur = fmt.get("duration")
    if not video:
        if any(s.get("codec_type") == "audio" for s in streams):  # voiceover, music, signature WAVs
            return {"isImage": False, "isAudio": True, "width": None, "height": None,
                    "duration": float(dur) if dur not in (None, "N/A") else 0.0, "hasAudio": True}
        raise PlanError("No video stream found.")
    is_image = any(k in fmt.get("format_name", "") for k in ("image2", "_pipe", "png", "webp"))
    return {
        "isImage": is_image,
        "width": video.get("width"),
        "height": video.get("height"),
        "duration": float(dur) if dur not in (None, "N/A") else 0.0,
        "hasAudio": any(s.get("codec_type") == "audio" for s in streams),
    }


VOICE_MIN_DB = -45.0     # a spoken track averages about -20 dB; a silent placeholder reads -91 dB
VOICE_MIN_SHARE = 0.4    # at least this much of the track must be audible (speech has short pauses)


def voice_check(path: Path, duration: float) -> str | None:
    """Why this track can't be a reel's voice over (it is silent or nearly so), or None when someone is speaking in it.
    George's rule (Dec 13, 2026): a reel is never made without a voice over, so the video server checks the sound itself."""
    out = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-vn", "-af", "silencedetect=noise=-40dB:d=0.4,volumedetect", "-f", "null", "-"],
        capture_output=True, text=True, timeout=120,
    )
    if out.returncode != 0:
        return "the voice over track could not be read."
    mean = re.search(r"mean_volume:\s*(-?[\d.]+|-inf) dB", out.stderr)
    level = float("-inf") if not mean or mean.group(1) == "-inf" else float(mean.group(1))
    quiet = sum(float(x) for x in re.findall(r"silence_duration:\s*([\d.]+)", out.stderr))
    audible = max(0.0, duration - quiet)
    if level < VOICE_MIN_DB or audible < max(2.0, duration * VOICE_MIN_SHARE):
        return (f"the voice over track is silent or nearly silent ({'no sound' if level == float('-inf') else f'{level:.0f} dB'}, "
                f"{audible:.1f} of {duration:.1f} s audible). A reel is never made without a voice over.")
    return None


def beat_grid(path: Path) -> dict:
    """Tempo of a music track (same method as the approved reels): spectral-flux onsets,
    autocorrelation over 70-180 BPM, then the beat phase. Empty if numpy is missing."""
    try:
        import numpy as np
    except ImportError:
        return {}
    sr, hop, n = 22050, 512, 1024
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-t", "120", "-ac", "1", "-ar", str(sr),
                          "-f", "f32le", "-"], capture_output=True, timeout=120).stdout
    x = np.frombuffer(raw, dtype=np.float32)
    if len(x) < sr * 8:
        return {}
    fr = np.lib.stride_tricks.sliding_window_view(x, n)[::hop] * np.hanning(n)
    spec = np.log1p(np.abs(np.fft.rfft(fr, axis=1)))
    on = np.maximum(0, np.diff(spec, axis=0)).sum(1)
    on = (on - on.mean()) / (on.std() or 1)
    fps = sr / hop
    ac = np.correlate(on, on, "full")[len(on) - 1:]
    lags = np.arange(1, len(ac)) / fps
    ok = (60 / lags > 70) & (60 / lags < 180)
    period = float(lags[ok][np.argmax(ac[1:][ok])])
    p = int(round(period * fps))
    phase = max(range(p), key=lambda ph: on[ph::p].sum()) if p > 0 else 0
    return {"beatPeriod": round(period, 3), "beatPhase": round(phase / fps, 3)}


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


# ---------------------------------------------------------------- inspect (Dec 6, 2026)
# Measures a source before Claude looks at it, so bad or already-edited files are dropped cheaply:
# picture (size, frame rate, bitrate, darkness, blur, shake), hard cuts (raw camera footage has none),
# the soundtrack (an edited post is mastered loud with a constant bed of music or voice) and logos or
# text that stay fixed while the camera moves (watermarks). One ffmpeg decode, first INSPECT_SECONDS.

INSPECT_SECONDS = 120
CAMERA_TAG = re.compile(r"com\.apple\.quicktime\.(make|model)|com\.android\.|^make$|^model$|location", re.I)
CAMERA_ENCODER = re.compile(r"DJI|GoPro|Insta360|Samsung|Pixel|iPhone|Apple|HEVC|AVC Coding|Ambarella", re.I)


def _metadata(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "stream=codec_type,codec_name,width,height,avg_frame_rate,bit_rate:stream_tags:stream_side_data=rotation"
         ":format=duration,bit_rate,format_name:format_tags", "-of", "json", str(path)],
        capture_output=True, text=True, timeout=60,
    )
    return json.loads(out.stdout or "{}")


def _rate(r) -> float:
    try:
        a, b = str(r).split("/")
        return float(a) / float(b) if float(b) else 0.0
    except (ValueError, ZeroDivisionError):
        return 0.0


def _overlay_box(f, w: int, h: int):
    """Edges that stay put in most frames of a ~3 s window while the picture moves: a logo,
    watermark or burned-in title. Returns [x0, y0, x1, y1] as fractions of the frame, or None."""
    import numpy as np
    n = len(f)
    if n < 6:
        return None
    best, best_box = 0.0, None
    win = min(n, 12)
    for s0 in range(0, n - win + 1, max(1, win // 2)):
        seg = f[s0:s0 + win]
        edges = (np.abs(np.diff(seg, axis=2))[:, :-1, :] + np.abs(np.diff(seg, axis=1))[:, :, :-1]) > 40
        moving = np.abs(np.diff(seg, axis=0)).mean(axis=0)  # per-pixel change between frames
        typical = float(np.median(moving))
        if typical < 4:  # camera still: everything looks "fixed", no evidence
            continue
        # Fixed edges where the picture changes far less than elsewhere (half-transparent logos still count).
        static = (edges.mean(axis=0) >= 0.9) & (moving[:-1, :-1] < typical * 0.5)
        static[:3, :] = static[-3:, :] = False
        static[:, :3] = static[:, -3:] = False
        c = 16
        hh, ww = static.shape[0] // c, static.shape[1] // c
        if not hh or not ww:
            continue
        cells = static[:hh * c, :ww * c].reshape(hh, c, ww, c).mean(axis=(1, 3)) >= 0.08
        if cells.sum() >= 2 and cells.sum() > best:
            ys, xs = np.nonzero(cells)
            best = float(cells.sum())
            best_box = [xs.min() * c / w, ys.min() * c / h, (xs.max() + 1) * c / w, (ys.max() + 1) * c / h]
    return [round(float(v), 3) for v in best_box] if best_box else None


def inspect_media(path: Path, info: dict, seconds: int = INSPECT_SECONDS) -> dict:
    """Plain numbers about a photo or video; the app turns them into keep/skip decisions."""
    meta = _metadata(path)
    streams = meta.get("streams", [])
    fmt = meta.get("format", {})
    video = next((s for s in streams if s.get("codec_type") == "video"), {}) or {}
    tags = {**(fmt.get("tags") or {}), **(video.get("tags") or {})}
    w, h = int(video.get("width") or info.get("width") or 0), int(video.get("height") or info.get("height") or 0)
    rot = 0
    for sd in video.get("side_data_list") or []:
        if "rotation" in sd:
            rot = abs(int(float(sd["rotation"])))
    if rot in (90, 270):
        w, h = h, w
    out = {
        "version": 1, "width": w, "height": h, "isImage": bool(info.get("isImage")),
        "duration": float(info.get("duration") or 0),
        "fps": round(_rate(video.get("avg_frame_rate")), 2),
        "bitrate": int(video.get("bit_rate") or fmt.get("bit_rate") or 0),
        "codec": video.get("codec_name"),
        "cameraTags": any(CAMERA_TAG.search(k) for k in tags) or bool(CAMERA_ENCODER.search(str(tags.get("encoder", "")))),
        "encoder": str(tags.get("encoder") or tags.get("comment") or "")[:60],
    }
    try:
        import numpy as np
    except ImportError:
        out["measured"] = False
        return out
    gw = 256
    gh = max(2, int(round(h * gw / max(w, 1) / 2)) * 2) if w and h else 144
    if out["isImage"]:
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-frames:v", "1", "-vf", f"scale={gw}:{gh},format=gray",
                              "-f", "rawvideo", "-"], capture_output=True, timeout=60).stdout
        f = np.frombuffer(raw[:gw * gh], np.uint8).reshape(-1, gh, gw).astype(np.float32) if len(raw) >= gw * gh else None
        if f is not None:
            lap = f[:, 1:-1, 1:-1] * 4 - f[:, :-2, 1:-1] - f[:, 2:, 1:-1] - f[:, 1:-1, :-2] - f[:, 1:-1, 2:]
            out.update(measured=True, brightness=round(float(f.mean()), 1), sharpness=round(float(lap.var()), 1))
        return out
    with tempfile.TemporaryDirectory() as td:
        wav = Path(td) / "a.f32"
        has_audio = bool(info.get("hasAudio"))
        # About 240 frames at most (4 a second, fewer for long clips) keeps memory near 100 MB.
        rate = 4 if out["duration"] <= 60 else max(1.0, round(240 / min(out["duration"], seconds), 2))
        cmd = ["ffmpeg", "-hide_banner", "-nostats", "-threads", "2", "-t", str(seconds), "-i", str(path), "-filter_complex",
               f"[0:v]fps=8,scale={gw}:{gh},format=gray,split[a][b];[a]fps={rate}[g];[b]select='gt(scene,0.4)',metadata=print[s]"
               + (";[0:a]asplit[x][y];[x]ebur128[e];[y]aresample=16000,aformat=channel_layouts=mono[m]" if has_audio else ""),
               "-map", "[g]", "-f", "rawvideo", "pipe:1", "-map", "[s]", "-f", "null", "-"]
        if has_audio:
            cmd += ["-map", "[e]", "-f", "null", "-", "-map", "[m]", "-f", "f32le", str(wav)]
        r = subprocess.run(cmd, capture_output=True, timeout=900)
        err = r.stderr.decode("utf-8", "replace")
        n = len(r.stdout) // (gw * gh)
        if n == 0:
            out["measured"] = False
            return out
        f = np.frombuffer(r.stdout[:n * gw * gh], np.uint8).reshape(n, gh, gw).astype(np.float32)
        bright = f.mean(axis=(1, 2))
        lap = f[:, 1:-1, 1:-1] * 4 - f[:, :-2, 1:-1] - f[:, 2:, 1:-1] - f[:, 1:-1, :-2] - f[:, 1:-1, 2:]
        sharp = lap.var(axis=(1, 2))
        # Shake: frame-to-frame shift (phase correlation) minus its smoothed path = jitter in pixels at 256 wide.
        win = np.outer(np.hanning(gh), np.hanning(gw)).astype(np.float32)
        shifts = []
        prev = np.fft.fft2(f[0] * win)
        for i in range(1, n):
            cur = np.fft.fft2(f[i] * win)
            cross, prev = cur * np.conj(prev), cur
            corr = np.fft.ifft2(cross / (np.abs(cross) + 1e-9)).real
            y, x = np.unravel_index(int(np.argmax(corr)), corr.shape)
            shifts.append((x - gw if x > gw // 2 else x, y - gh if y > gh // 2 else y))
        jitter = np.zeros(1)
        if len(shifts) >= 5:
            sh = np.array(shifts, float)
            k = np.ones(5) / 5
            smooth = np.stack([np.convolve(sh[:, j], k, "same") for j in range(2)], 1)
            jitter = np.linalg.norm(sh - smooth, axis=1)
        cuts = [float(t) for t in re.findall(r"pts_time:([0-9.]+)", err)]
        out.update(
            measured=True, seconds=round(n / rate, 1),
            brightness=round(float(np.median(bright)), 1), darkShare=round(float((bright < 35).mean()), 3),
            sharpness=round(float(np.median(sharp)), 1), blurryShare=round(float((sharp < 60).mean()), 3),
            shakyShare=round(float((jitter * (rate / 4) > 6).mean()), 3),
            cuts=len(cuts), cutTimes=[round(t, 2) for t in cuts[:20]],
            overlay=_overlay_box(f, gw, gh),
        )
        if has_audio:
            m_i = re.findall(r"^\s+I:\s+(-?[0-9.]+) LUFS", err, re.M)
            m_lra = re.findall(r"^\s+LRA:\s+([0-9.]+) LU", err, re.M)
            x = np.fromfile(wav, np.float32) if wav.exists() else np.zeros(0, np.float32)
            a = {"loudness": float(m_i[-1]) if m_i else None, "loudnessRange": float(m_lra[-1]) if m_lra else None}
            if len(x) >= 16000:
                fr = np.lib.stride_tricks.sliding_window_view(x, 512)[::256]
                db = 20 * np.log10(np.sqrt((fr ** 2).mean(1)) + 1e-9)
                logs = np.log(np.abs(np.fft.rfft(fr * np.hanning(512), axis=1)) + 1e-9)
                # A raw clip's quiet moments are near silence; an edit keeps a music/voice bed under everything.
                a["floor"] = round(float(np.percentile(db, 10)), 1)
                a["peak"] = round(float(np.percentile(db, 95)), 1)
                # Steady noise (generator, wind) has the same spectrum all the time; music and speech change.
                a["steadiness"] = round(float(np.corrcoef(logs[:-8:4].ravel(), logs[8::4].ravel())[0, 1]), 3) if len(logs) > 40 else None
            out["audio"] = {k: (round(v, 1) if isinstance(v, float) else v) for k, v in a.items()}
    return out



MOMENTS_VERSION = 1


def measure_moments(path: Path, tmp: Path) -> list[dict] | None:
    """Sample the visible centre crop four times per second, across the full clip."""
    try:
        import numpy as np
    except ImportError:
        return None
    w, h, rate = 90, 160, 4
    window = np.outer(np.hanning(h), np.hanning(w))
    with tempfile.TemporaryFile(dir=tmp) as raw:
        try:
            result = subprocess.run(
                ["ffmpeg", "-v", "error", "-threads", "2", "-filter_threads", "1", "-i", str(path), "-map", "0:v:0",
                 "-vf", f"fps={rate},scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},format=gray",
                 "-f", "rawvideo", "-"], stdout=raw, stderr=subprocess.DEVNULL, timeout=40,
            )
        except (OSError, subprocess.TimeoutExpired):
            return None
        if result.returncode:
            return None
        raw.seek(0)
        moments = []
        before = before_fft = previous_shift = None
        batch_size = w * h * rate
        for batch in iter(lambda: raw.read(batch_size), b""):
            n = len(batch) // (w * h)
            if not n:
                break
            frames = np.frombuffer(batch[:n * w * h], np.uint8).reshape(n, h, w).astype(np.float32)
            lap = (4 * frames[:, 1:-1, 1:-1] - frames[:, :-2, 1:-1] - frames[:, 2:, 1:-1]
                   - frames[:, 1:-1, :-2] - frames[:, 1:-1, 2:])
            sharpness = min(1, float(np.median(lap.var(axis=(1, 2)))) / 250)
            brightness = float(np.median(frames.mean(axis=(1, 2))))
            light = max(0, min(1, (brightness - 28) / 55, (243 - brightness) / 35))
            motion, shake = [], []
            for frame in frames:
                frame_fft = np.fft.fft2(frame * window)
                if before is not None:
                    motion.append(float(np.abs(frame - before).mean()))
                    cross = frame_fft * np.conj(before_fft)
                    corr = np.fft.ifft2(cross / (np.abs(cross) + 1e-9)).real
                    y, x = np.unravel_index(int(np.argmax(corr)), corr.shape)
                    shift = np.array((x if x <= w // 2 else x - w, y if y <= h // 2 else y - h))
                    if previous_shift is not None:
                        shake.append(float(np.linalg.norm(shift - previous_shift)))
                    previous_shift = shift
                before, before_fft = frame, frame_fft
            jitter = float(np.percentile(shake, 75)) if shake else 0
            steady = 1 / (1 + (jitter / 3.5) ** 2)
            action = min(1, float(np.percentile(motion, 75)) / 16) if motion else 0
            moments.append({
                "second": len(moments),
                "quality": round(0.52 * sharpness + 0.28 * light + 0.2 * steady, 3),
                "action": round(action * steady * light, 3),
            })
    return moments or None


def overlay_crop(path: Path, info: dict, box, tmp: Path) -> str | None:
    """A zoomed JPEG of the fixed region, from the middle of the clip, for Claude to read."""
    if not box:
        return None
    x0, y0, x1, y1 = (max(0.0, min(1.0, float(v))) for v in box)
    pad = 0.03
    x0, y0, x1, y1 = max(0, x0 - pad), max(0, y0 - pad), min(1, x1 + pad), min(1, y1 + pad)
    if x1 - x0 < 0.02 or y1 - y0 < 0.02:
        return None
    at = (info.get("duration") or 0) / 2
    dest = tmp / "overlay.jpg"
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{at:.3f}", "-i", str(path), "-frames:v", "1",
                    "-vf", f"crop=iw*{x1 - x0:.4f}:ih*{y1 - y0:.4f}:iw*{x0:.4f}:ih*{y0:.4f},scale='min(1024,iw*3)':-2",
                    "-q:v", "3", str(dest)], capture_output=True, timeout=60)
    return base64.b64encode(dest.read_bytes()).decode() if dest.exists() else None


# ---------------------------------------------------------------- jobs


# ---------------------------------------------------------------- Marva reel (approved Dec 3, 2026)
# The look George approved: cinematic grade, beat-snapped cuts, punch-ins and 0.5x slow-motion pans,
# the exact "Que dice mi gente" / "Puro 956" WAVs alone (never under music), Drive music under the voice,
# word-synced outlined captions in Marva green (no text boxes), logo bug, big end logo.
# Source of truth: reels/marva-reel-edit-rules.md in project files.

REEL_FONT = "Inter Display Black"
REEL_GREEN = "&H000BB02A&"  # #2AB00B as ASS BGR
REEL_MOTIONS = ("pushin", "pullout", "punch", "punchin", "panleft", "panright")
REEL_GRADE = ("eq=contrast=1.13:saturation=1.28:gamma=0.96:brightness=-0.01,"
              "colorbalance=rs=-0.05:gs=0.0:bs=0.06:rm=0.02:bm=-0.02:rh=0.06:gh=0.02:bh=-0.05,"
              "curves=master='0/0.02 0.25/0.21 0.5/0.5 0.75/0.8 1/0.98',"
              "unsharp=5:5:0.55,vignette=angle=PI/4.6")
ASS_UNSAFE = re.compile(r"[{}\\\n\r]")

# Where the words and logos sit on a reel. A plan's "layout" can move or shrink four groups away from the
# approved spots; dx and dy are shares of the frame, scale shrinks the group around its anchor (pixels on W x H).
# The same numbers place the group in the render and in the measured layout the Studio checks.
REEL_GROUPS = {
    "captions": (540, 1360),  # the spoken words and the intro line: centre, bottom edge
    "hook": (540, 250),       # the big opening words: centre, top edge
    "logo": (1040, 150),      # the corner logo: its top right corner
    "end": (540, 920),        # the closing card: big logo, website, phone and sign-off, moved together
}


def esc(path) -> str:
    """Quote a file path for an ffmpeg filter argument."""
    return "'" + str(path).replace("\\", "\\\\").replace("'", "'\\\\\\''").replace(":", "\\:") + "'"


def _ass_text(t: str, limit: int) -> str:
    t = ASS_UNSAFE.sub(" ", str(t)).strip()
    if not t or len(t) > limit:
        raise PlanError("Reel text missing or too long.")
    return t


def validate_reel(plan: dict, source_info) -> dict:
    """Checks a reel plan. Times in words/cuts/hookUntil are seconds from the start of the voiceover."""
    def src(key, want):
        sid = plan.get(key)
        info = source_info(sid) if isinstance(sid, str) and ID_RE.match(sid) else None
        if not info or (want == "audio" and not info.get("hasAudio")) or (want == "image" and not info.get("isImage")):
            raise PlanError(f"{key}: unknown or wrong kind of source.")
        return sid, info
    out = {"kind": "marva_reel"}
    for k in ("introSourceId", "outroSourceId", "voiceSourceId", "musicSourceId"):
        out[k], info = src(k, "audio")
        out[k.replace("SourceId", "Seconds")] = round(info["duration"], 3)
    out["logoSourceId"], _ = src("logoSourceId", "image")
    if not 2 <= out["voiceSeconds"] <= 60:
        raise PlanError("Voiceover must be 2 to 60 seconds.")
    try:
        out["beatPeriod"] = float(plan.get("beatPeriod", 0.5))
        out["musicPhase"] = float(plan.get("musicPhase", 0))
        out["musicVolume"] = float(plan.get("musicVolume", 0.2))
    except (TypeError, ValueError):
        raise PlanError("Beat and music numbers must be numbers.")
    if not 0.25 <= out["beatPeriod"] <= 1.5 or out["musicPhase"] < 0 or not 0 <= out["musicVolume"] <= 1:
        raise PlanError("Beat period 0.25-1.5 s, phase 0 or more, music volume 0-1.")
    shots = plan.get("shots")
    if not isinstance(shots, list) or not 3 <= len(shots) <= 20:
        raise PlanError("A reel needs 3 to 20 shots (intro, body, outro).")
    clean = []
    for i, sh in enumerate(shots):
        sid = sh.get("sourceId")
        info = source_info(sid) if isinstance(sid, str) and ID_RE.match(sid) else None
        if not info or info.get("isAudio"):
            raise PlanError(f"Shot {i + 1}: unknown video.")
        try:
            start, speed = float(sh.get("start", 0)), float(sh.get("speed", 1))
        except (TypeError, ValueError):
            raise PlanError(f"Shot {i + 1}: start and speed must be numbers.")
        if sh.get("motion") not in REEL_MOTIONS or speed not in (0.5, 1.0) or start < 0:
            raise PlanError(f"Shot {i + 1}: motion, speed (0.5 or 1) or start is wrong.")
        if not info.get("isImage") and start >= info["duration"]:
            raise PlanError(f"Shot {i + 1}: starts past the end of its video.")
        clean.append({"sourceId": sid, "start": round(start, 3), "speed": speed, "motion": sh["motion"],
                      "flash": bool(sh.get("flash")), "srcSeconds": info["duration"], "isImage": bool(info.get("isImage"))})
    out["shots"] = clean
    cuts = plan.get("cuts")
    if not isinstance(cuts, list) or len(cuts) != len(clean) - 3:
        raise PlanError("cuts: one time per change between body shots (shots minus 3).")
    try:
        cuts = [round(float(c), 3) for c in cuts]
    except (TypeError, ValueError):
        raise PlanError("cuts must be numbers.")
    if cuts != sorted(cuts) or (cuts and (cuts[0] <= 0.5 or cuts[-1] >= out["voiceSeconds"] - 0.5)):
        raise PlanError("cuts must rise and sit inside the voiceover.")
    out["cuts"] = cuts
    words = plan.get("words")
    if not isinstance(words, list) or not 1 <= len(words) <= 400:
        raise PlanError("words: 1 to 400 timed words.")
    cw = []
    for w in words:
        try:
            a, b, t = float(w[0]), float(w[1]), _ass_text(w[2], 30)
        except (TypeError, ValueError, IndexError):
            raise PlanError("Each word is [start, end, text].")
        if not 0 <= a <= b <= out["voiceSeconds"] + 0.5:
            raise PlanError("A word sits outside the voiceover.")
        cw.append([round(a, 3), round(b, 3), t])
    out["words"] = cw
    hook = str(plan.get("hook", ""))
    out["hook"] = "\\N".join(_ass_text(x, 30) for x in hook.split("\n")[:3])
    try:
        out["hookUntil"] = min(max(float(plan.get("hookUntil", 3)), 0.5), 10.0)
    except (TypeError, ValueError):
        raise PlanError("hookUntil must be a number.")
    out["introText"] = _ass_text(plan.get("introText", "¡QUÉ DICE MI GENTE!"), 40)
    out["outroText"] = _ass_text(plan.get("outroText", "¡PURO 956!"), 40)
    out["endLines"] = [_ass_text(x, 40) for x in (plan.get("endLines") or ["marvaroofing.com", "956-217-9989"])][:3]
    total = out["introSeconds"] + 0.12 + out["voiceSeconds"] + 0.25 + out["outroSeconds"]
    if total > MAX_TOTAL_SECONDS:
        raise PlanError("Reel too long.")
    out["duration"] = round(total, 3)
    layout = validate_layout(plan.get("layout"))
    if layout:
        out["layout"] = layout
    return out


def validate_layout(raw) -> dict:
    """A clean copy of a reel layout: only groups that differ from the approved spots."""
    if raw is None:
        return {}
    if not isinstance(raw, dict) or not set(raw) <= set(REEL_GROUPS):
        raise PlanError(f"layout: only {', '.join(REEL_GROUPS)} can be moved.")
    out = {}
    for name, v in raw.items():
        try:
            dx, dy, scale = float(v.get("dx", 0)), float(v.get("dy", 0)), float(v.get("scale", 1))
        except (AttributeError, TypeError, ValueError):
            raise PlanError("layout: dx, dy and scale must be numbers.")
        if not (abs(dx) <= 0.6 and abs(dy) <= 0.6 and 0.5 <= scale <= 1):
            raise PlanError("layout: moves up to 0.6 of the frame, scale 0.5 to 1.")
        if dx or dy or scale != 1:
            out[name] = {"dx": round(dx, 4), "dy": round(dy, 4), "scale": round(scale, 4)}
    return out


def _reel_motion(kind: str, d: float):
    p = f"min(it/{d:.3f},1)"
    ease = f"(1-pow(1-{p},3))"
    x, y = "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"
    z = {"pushin": f"1.04+0.16*{p}", "pullout": f"1.22-0.18*{p}",
         "punch": f"1.0+0.28*pow(1-min(it/0.35,1),3)+0.06*{p}", "punchin": f"1.02+0.22*{ease}"}.get(kind, "1.18")
    if kind == "panleft":
        x = f"(iw-iw/zoom)*(1-{p})"
    if kind == "panright":
        x = f"(iw-iw/zoom)*{p}"
    return z, x, y


def _ts(t: float) -> str:
    t = max(0.0, t)
    return f"{int(t // 3600)}:{int(t % 3600 // 60):02d}:{t % 60:05.2f}"


def _run(cmd, timeout=1800):
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if res.returncode != 0:
        raise RuntimeError((res.stderr or "ffmpeg failed").strip()[-800:])


def reel_timeline(plan: dict) -> dict:
    """Shot boundaries on the reel clock: intro shot, body shots cut on words snapped to the beat, outro shot."""
    intro, vo_at = plan["introSeconds"], plan["introSeconds"] + 0.12
    outro_at = vo_at + plan["voiceSeconds"] + 0.25
    total = outro_at + plan["outroSeconds"]
    per = plan["beatPeriod"]

    def snap(t):
        b = intro + round((t - intro) / per) * per
        return b if abs(b - t) <= 0.22 else t
    bounds = [0.0, intro] + [snap(vo_at + c - 0.08) for c in plan["cuts"]] + [outro_at, total]
    for a, b in zip(bounds, bounds[1:]):
        if b - a < 0.3:
            raise PlanError("Two cuts are too close together.")
    return {"intro": intro, "voAt": vo_at, "outroAt": outro_at, "total": total, "bounds": bounds}


def reel_place(plan: dict, group: str):
    """The group's scale, and a function that puts a point of the approved design where the layout wants it."""
    ax, ay = REEL_GROUPS[group]
    m = (plan.get("layout") or {}).get(group, {})
    dx, dy, k = m.get("dx", 0) * W, m.get("dy", 0) * H, m.get("scale", 1)
    return k, lambda x, y: (ax + (x - ax) * k + dx, ay + (y - ay) * k + dy)


def reel_text(plan: dict, tl: dict, only: str | None = None) -> tuple[list[str], list[dict]]:
    """Every word on a reel as a subtitle script, plus what each item is and when it shows.
    `only` keeps one element (to measure it); the render uses them all."""
    vo_at, outro_at, total, intro = tl["voAt"], tl["outroAt"], tl["total"], tl["intro"]

    def style(name, group, size, color, outline, shadow, align, side, y):
        # MarginV counts from the bottom for align 2 and from the top for align 8. The margins shrink the
        # line width with the text, so a smaller group breaks its lines in the same places.
        k, at = reel_place(plan, group)
        half = (W / 2 - side) * k
        x, y = at(W / 2, y)
        left, right, v = round(x - half), round(W - x - half), round(H - y if align == 2 else y)
        return (f"Style: {name},{REEL_FONT},{round(size * k)},{color},&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,"
                f"{round(outline * k)},{round(shadow * k)},{align},{left},{right},{v},1")
    white = "&H00FFFFFF"
    head = ["[Script Info]", "ScriptType: v4.00+", f"PlayResX: {W}", f"PlayResY: {H}", "WrapStyle: 0", "", "[V4+ Styles]",
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
            style("Cap", "captions", 84, white, 6, 3, 2, 70, H - 560),
            style("Hook", "hook", 96, white, 7, 4, 8, 60, 250),
            style("Intro", "captions", 112, REEL_GREEN, 7, 4, 2, 60, H - 560),
            style("Sig", "end", 112, REEL_GREEN, 7, 4, 2, 60, H - 560),
            style("Url", "end", 68, white, 5, 3, 8, 60, 1040),
            "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
    pop = r"{\fscx70\fscy70\t(0,120,\fscx100\fscy100)}"
    plain = lambda t: t.replace("\\N", " ")  # noqa: E731
    lines, items = [], []

    def add(element, group, text, start, end, dialogues):
        if only is None or only == element:
            items.append({"element": element, "group": group, "text": text, "start": round(start, 3), "end": round(end, 3)})
            lines.extend(dialogues)
    add("intro", "captions", plan["introText"], 0, intro, [f"Dialogue: 1,{_ts(0)},{_ts(intro)},Intro,,0,0,0,,{pop}{plan['introText']}"])
    add("signoff", "end", plan["outroText"], outro_at, total, [f"Dialogue: 1,{_ts(outro_at)},{_ts(total)},Sig,,0,0,0,,{pop}{plan['outroText']}"])
    add("hook", "hook", plain(plan["hook"]), 0.05, vo_at + plan["hookUntil"],
        [f"Dialogue: 2,{_ts(0.05)},{_ts(vo_at + plan['hookUntil'])},Hook,,0,0,0,,{{\\fscx60\\fscy60\\t(0,160,\\fscx100\\fscy100)}}{plan['hook']}"])
    add("contact", "end", " / ".join(plan["endLines"]), outro_at + 0.15, total,
        [f"Dialogue: 2,{_ts(outro_at + 0.15)},{_ts(total)},Url,,0,0,0,,{{\\fad(150,0)}}" + "\\N".join(plan["endLines"])])
    chunks, cur = [], []
    for w in plan["words"]:
        cur.append(w)
        if len(cur) == 3 or w[2][-1] in ".,!?":
            chunks.append(cur)
            cur = []
    if cur:
        chunks.append(cur)
    for ci, ch in enumerate(chunks):
        nxt = chunks[ci + 1][0][0] if ci + 1 < len(chunks) else ch[-1][1] + 0.3
        ds, en = [], ch[-1][1]
        for wi, w in enumerate(ch):
            en = ch[wi + 1][0] if wi + 1 < len(ch) else min(nxt, ch[-1][1] + 0.35)
            txt = " ".join((f"{{\\c{REEL_GREEN}}}{x[2].upper()}{{\\c&H00FFFFFF&}}" if j == wi else x[2].upper()) for j, x in enumerate(ch))
            ds.append(f"Dialogue: 0,{_ts(vo_at + w[0])},{_ts(vo_at + en)},Cap,,0,0,0,,{pop if wi == 0 else ''}{txt}")
        add("caption", "captions", " ".join(x[2] for x in ch), vo_at + ch[0][0], vo_at + en, ds)
    return head + lines, items


def reel_logos(plan: dict, tl: dict) -> tuple[dict, dict]:
    """The corner logo and the big closing logo: their size and ffmpeg overlay, for the render and the measuring."""
    k, at = reel_place(plan, "logo")
    size, (right, top) = round(150 * k), at(W - 40, 150)
    bug = {"element": "logo", "group": "logo", "text": "Marva logo", "start": tl["intro"], "end": tl["outroAt"],
           "scale": f"scale={size}:{size}", "overlay": f"overlay={round(right) - size}:{round(top)}:enable='between(t,{tl['intro']},{tl['outroAt']})'"}
    k, at = reel_place(plan, "end")
    size, (mid, top) = round(520 * k), at(W / 2, 480)
    big = {"element": "end_logo", "group": "end", "text": "Big Marva logo", "start": tl["outroAt"], "end": tl["total"],
           "scale": f"scale={size}:{size}",
           "overlay": f"overlay={round(mid - size / 2)}:'{round(top)}-{round(60 * k)}*max(0,1-(t-{tl['outroAt']})/0.25)':enable='gte(t,{tl['outroAt']})'"}
    return bug, big


LAYOUT_VERSION = 1
BBOX_LINE = re.compile(r"lavfi\.bbox\.(x1|x2|y1|y2)=(\d+)")


def _ink_boxes(start: float, end: float, extra: list[str], graph: str) -> list[tuple]:
    """Where an overlay's ink is on every frame between start and end, as [frame, x0, y0, x1, y1] in pixels.
    The overlay is drawn alone on white at the reel's own size and clock, so nothing in the footage is mistaken for it."""
    first, last = max(0, int(start * FPS) - 1), int(end * FPS) + 2
    res = subprocess.run(
        ["ffmpeg", "-hide_banner", "-v", "error", "-f", "lavfi", "-i", f"color=c=white:s={W}x{H}:r={FPS}:d={(last - first) / FPS:.4f}", *extra,
         "-filter_complex", f"[0:v]setpts=PTS+{first}/{FPS}/TB[bg];{graph}[ink];[ink]format=gray,negate,bbox=min_val=48,metadata=print:file=-[o]",
         "-map", "[o]", "-frames:v", str(last - first), "-fps_mode", "passthrough", "-f", "null", "-"],
        capture_output=True, text=True, timeout=600)
    if res.returncode != 0:
        raise RuntimeError((res.stderr or "measuring failed").strip()[-400:])
    boxes, frame, box = [], None, {}
    for line in res.stdout.splitlines():
        if line.startswith("frame:"):
            frame, box = round(float(line.split("pts_time:")[1]) * FPS), {}
            continue
        m = BBOX_LINE.match(line)
        if m:
            box[m.group(1)] = int(m.group(2))
            if len(box) == 4:
                boxes.append((frame, box["x1"], box["y1"], box["x2"] + 1, box["y2"] + 1))
    return boxes


def _runs(boxes: list[tuple]) -> list[list[float]]:
    """Frames in a row with the same box become one run: [from, to, x0, y0, x1, y1], times in seconds, places as shares of the frame."""
    runs: list = []
    for f, *b in boxes:
        if runs and runs[-1][1] == f and runs[-1][2] == b:
            runs[-1][1] = f + 1
        else:
            runs.append([f, f + 1, b])
    return [[round(a / FPS, 3), round(z / FPS, 3), round(b[0] / W, 4), round(b[1] / H, 4), round(b[2] / W, 4), round(b[3] / H, 4)] for a, z, b in runs]


def measure_reel(plan: dict, source_path, td: Path) -> dict:
    """Where every word and logo of a reel really is, on every frame: pop-ins, fades and the logo drop included.
    It draws the same subtitle script and logo overlays the render burns in, one element at a time."""
    tl = reel_timeline(plan)
    items = []
    for element in ("intro", "hook", "caption", "contact", "signoff"):
        ass, found = reel_text(plan, tl, element)
        f = td / f"{element}.ass"
        f.write_text("\n".join(ass) + "\n", encoding="utf-8")
        boxes = _ink_boxes(found[0]["start"], found[-1]["end"], [], f"[bg]ass={esc(f)}")
        for i, it in enumerate(found):
            # A frame belongs to the last caption that has started by then.
            until = found[i + 1]["start"] if i + 1 < len(found) else 1e9
            items.append({**it, "runs": _runs([b for b in boxes if (i == 0 or b[0] / FPS >= it["start"] - 0.006) and b[0] / FPS < until - 0.006])})
    logo = str(source_path(plan["logoSourceId"]))
    for lg in reel_logos(plan, tl):
        boxes = _ink_boxes(lg["start"], lg["end"], ["-loop", "1", "-i", logo],
                           f"[1:v]{lg['scale']},format=rgba,colorchannelmixer=rr=0:gg=0:bb=0[lg];[bg][lg]{lg['overlay']}")
        items.append({**{k: lg[k] for k in ("element", "group", "text")}, "start": round(lg["start"], 3), "end": round(lg["end"], 3), "runs": _runs(boxes)})
    if any(not it["runs"] for it in items):
        raise RuntimeError("Part of the reel's words or logos could not be measured.")
    layout = plan.get("layout") or {}
    return {"version": LAYOUT_VERSION, "width": W, "height": H, "fps": FPS, "duration": round(tl["total"], 3),
            "groups": {g: {"anchor": [round(x / W, 6), round(y / H, 6)], "dx": 0, "dy": 0, "scale": 1, **layout.get(g, {})} for g, (x, y) in REEL_GROUPS.items()},
            "items": sorted(items, key=lambda it: it["start"])}


def render_reel(plan: dict, source_path, td: Path, out: Path) -> None:
    tl = reel_timeline(plan)
    bounds, vo_at, outro_at, total, intro = tl["bounds"], tl["voAt"], tl["outroAt"], tl["total"], tl["intro"]
    clips = []
    for i, sh in enumerate(plan["shots"]):
        d = bounds[i + 1] - bounds[i]
        z, x, y = _reel_motion(sh["motion"], d)
        vf = (f"setpts=PTS/{sh['speed']},fps={FPS},"
              f"scale={int(W * 1.5)}:{int(H * 1.5)}:force_original_aspect_ratio=increase:flags=lanczos,"
              f"crop={int(W * 1.5)}:{int(H * 1.5)},zoompan=z='{z}':x='{x}':y='{y}':d=1:s={W}x{H}:fps={FPS},"
              f"{REEL_GRADE},format=yuv420p" + (",fade=t=in:st=0:d=0.18:color=white" if sh["flash"] else ""))
        src = ["-loop", "1", "-i", str(source_path(sh["sourceId"]))] if sh["isImage"] else \
            ["-ss", str(sh["start"]), "-t", f"{d * sh['speed'] + 0.1:.3f}", "-i", str(source_path(sh["sourceId"]))]
        o = td / f"shot{i:02d}.mp4"
        _run(["ffmpeg", "-v", "error", "-y", *src, "-an", "-vf", vf, "-t", f"{d:.4f}", "-r", str(FPS),
              "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", str(o)])
        clips.append(o)
    lst = td / "list.txt"
    lst.write_text("".join(f"file '{c}'\n" for c in clips))
    base = td / "base.mp4"
    _run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", str(base)])

    ass, _ = reel_text(plan, tl)
    assp = td / "caps.ass"
    assp.write_text("\n".join(ass) + "\n", encoding="utf-8")

    mix = td / "mix.wav"
    mus_len = outro_at - 0.1 - intro
    ph = plan["musicPhase"]
    _run(["ffmpeg", "-v", "error", "-y", "-i", str(source_path(plan["introSourceId"])), "-i", str(source_path(plan["voiceSourceId"])),
          "-i", str(source_path(plan["musicSourceId"])), "-i", str(source_path(plan["outroSourceId"])), "-filter_complex",
          f"[0:a]aresample=48000,aformat=channel_layouts=stereo[i];"
          f"[1:a]aresample=48000,aformat=channel_layouts=stereo,adelay={int(vo_at * 1000)}:all=1[v];"
          f"[2:a]aresample=48000,aformat=channel_layouts=stereo,atrim={ph}:{ph + mus_len},asetpts=PTS-STARTPTS,"
          f"volume={plan['musicVolume']},afade=t=in:d=0.08,afade=t=out:st={mus_len - 0.7}:d=0.7,adelay={int(intro * 1000)}:all=1[m];"
          f"[3:a]aresample=48000,aformat=channel_layouts=stereo,adelay={int(round(outro_at * 1000))}:all=1[o];"
          f"[i][v][m][o]amix=inputs=4:normalize=0:duration=longest,atrim=0:{total:.3f}[a]",
          "-map", "[a]", "-c:a", "pcm_s16le", str(mix)])

    logo = str(source_path(plan["logoSourceId"]))
    bug, big = reel_logos(plan, tl)
    fc = (f"[0:v]ass={esc(assp)}[c];[1:v]{bug['scale']},format=rgba,colorchannelmixer=aa=0.92[bug];[2:v]{big['scale']},format=rgba[big];"
          f"[c][bug]{bug['overlay']}[c2];[c2][big]{big['overlay']}[v]")
    _run(["ffmpeg", "-v", "error", "-y", "-i", str(base), "-loop", "1", "-i", logo, "-loop", "1", "-i", logo, "-i", str(mix),
          "-filter_complex", fc, "-map", "[v]", "-map", "3:a", "-t", f"{total:.3f}", "-c:v", "libx264", "-preset", "slow",
          "-crf", "18", "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", str(FPS), "-c:a", "aac", "-b:a", "192k",
          "-ar", "48000", "-movflags", "+faststart", str(out)])


# ---------------------------------------------------------------- Marva story (George, Dec 14, 2026)
# Instagram and Facebook Stories made from job PHOTOS, not video, and "very animated": every photo
# zooms into a close-up of the detail the tip is about, a short shake on each cut, a moving
# transition between photos, words that pop in line by line, and an end card with the logo and phone.
# One language per story. The words are a homeowner tip; the Studio checks them before it asks for this.
# George, Dec 14 2026: stories have a voice over too ("they are just not that good without it"). Each photo
# changes when the voice starts its line, the last line plays over the end card, and, like a reel,
# a story with a silent or missing voice track is refused (voice_check).

STORY_MOTIONS = ("closeup", "punch", "drift", "pullback")
STORY_TRANSITIONS = ("zoomin", "slideleft", "smoothup", "circleopen", "wiperight", "slideup")
STORY_XFADE = 0.3
STORY_END_SECONDS = 2.8
STORY_VOICE_AT = 0.2
STORY_TAIL = 0.9


def validate_story(plan: dict, source_info) -> dict:
    """Checks a story plan: 3 to 6 photos, each with a close-up point, a motion and 1 to 3 short lines."""
    def src(key, want):
        sid = plan.get(key)
        info = source_info(sid) if isinstance(sid, str) and ID_RE.match(sid) else None
        if not info or (want == "audio" and not info.get("hasAudio")) or (want == "image" and not info.get("isImage")):
            raise PlanError(f"{key}: unknown or wrong kind of source.")
        return sid, info
    out = {"kind": "marva_story"}
    out["voiceSourceId"], voice = src("voiceSourceId", "audio")
    out["voiceSeconds"] = round(voice["duration"], 3)
    if not 3 <= out["voiceSeconds"] <= 40:
        raise PlanError("The story's voice over must be 3 to 40 seconds.")
    out["musicSourceId"], music = src("musicSourceId", "audio")
    out["logoSourceId"], _ = src("logoSourceId", "image")
    try:
        out["beatPeriod"] = float(plan.get("beatPeriod", 0.5))
        out["musicPhase"] = float(plan.get("musicPhase", 0))
        out["musicVolume"] = float(plan.get("musicVolume", 0.22))
    except (TypeError, ValueError):
        raise PlanError("Beat and music numbers must be numbers.")
    if not 0.25 <= out["beatPeriod"] <= 1.5 or out["musicPhase"] < 0 or not 0 <= out["musicVolume"] <= 1:
        raise PlanError("Beat period 0.25-1.5 s, phase 0 or more, music volume 0-1.")
    shots = plan.get("shots")
    if not isinstance(shots, list) or not 3 <= len(shots) <= 6:
        raise PlanError("A story needs 3 to 6 photos.")
    clean = []
    for i, sh in enumerate(shots):
        sid = sh.get("sourceId") if isinstance(sh, dict) else None
        info = source_info(sid) if isinstance(sid, str) and ID_RE.match(sid) else None
        if not info or not info.get("isImage"):
            raise PlanError(f"Photo {i + 1}: a story is made of photos only.")
        auto = sh.get("fx") is None or sh.get("fy") is None
        try:
            fx, fy = (-1.0, -1.0) if auto else (float(sh["fx"]), float(sh["fy"]))
        except (TypeError, ValueError):
            raise PlanError(f"Photo {i + 1}: the close-up point must be numbers.")
        if not (auto or (0 <= fx <= 1 and 0 <= fy <= 1)) or sh.get("motion") not in STORY_MOTIONS:
            raise PlanError(f"Photo {i + 1}: close-up point 0-1 and a known motion.")
        lines = sh.get("lines")
        if not isinstance(lines, list) or not 1 <= len(lines) <= 3:
            raise PlanError(f"Photo {i + 1}: 1 to 3 lines of words.")
        green = sh.get("green", len(lines) - 1)
        clean.append({"sourceId": sid, "fx": round(fx, 3), "fy": round(fy, 3), "motion": sh["motion"],
                      "lines": [_ass_text(x, 26) for x in lines],
                      "green": green if isinstance(green, int) and 0 <= green < len(lines) else -1})
    out["shots"] = clean
    # cuts: on the voice's clock, when photo 2, 3... and the end card start (one per photo).
    cuts = plan.get("cuts")
    try:
        cuts = [round(float(c), 3) for c in cuts] if isinstance(cuts, list) else None
    except (TypeError, ValueError):
        cuts = None
    if not cuts or len(cuts) != len(clean) or cuts != sorted(cuts) or cuts[0] < 1.2 or cuts[-1] > out["voiceSeconds"] \
            or any(b - a < 1.2 for a, b in zip(cuts, cuts[1:])):
        raise PlanError("cuts: one rising time per photo, at least 1.2 s apart, inside the voice over.")
    out["cuts"] = cuts
    out["label"] = _ass_text(plan.get("label", "HOMEOWNER TIP"), 30)
    out["endLines"] = [_ass_text(x, 30) for x in (plan.get("endLines") or ["FREE INSPECTION", "956-217-9989"])][:3]
    total = STORY_VOICE_AT + max(out["voiceSeconds"], cuts[-1] + STORY_END_SECONDS - 0.6) + STORY_TAIL
    if total > 45 or total > music["duration"] - out["musicPhase"]:
        raise PlanError("Story too long for its music (45 s at most).")
    out["duration"] = round(total, 3)
    return out


def focus_point(path: Path) -> tuple[float, float]:
    """Where a close-up should land when the Studio didn't say: the most detailed spot, away from the edges."""
    try:
        import numpy as np
        w, h = 48, 64
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},format=gray",
                              "-frames:v", "1", "-f", "rawvideo", "-"], capture_output=True, timeout=60).stdout
        g = np.frombuffer(raw, dtype=np.uint8).reshape(h, w).astype(np.float32)
        e = np.abs(np.diff(g, axis=0))[:, :-1] + np.abs(np.diff(g, axis=1))[:-1, :]
        k = np.ones((7, 7), np.float32) / 49
        pad = np.pad(e, 3, mode="edge")
        sm = sum(pad[i:i + e.shape[0], j:j + e.shape[1]] * k[i, j] for i in range(7) for j in range(7))
        y0, y1, x0, x1 = int(e.shape[0] * 0.22), int(e.shape[0] * 0.78), int(e.shape[1] * 0.22), int(e.shape[1] * 0.78)
        sub = sm[y0:y1, x0:x1]
        yy, xx = np.unravel_index(int(np.argmax(sub)), sub.shape)
        return round(float(x0 + xx + 0.5) / e.shape[1], 3), round(float(y0 + yy + 0.5) / e.shape[0], 3)
    except Exception:  # noqa: BLE001 - a centre close-up is always fine
        return 0.5, 0.5


def _story_motion(kind: str, d: float, fx: float, fy: float):
    """zoompan z/x/y: ease into a close-up of (fx, fy), with a short shake on the cut."""
    p = f"min(it/{d:.3f},1)"
    ease = f"(1-pow(1-{p},3))"
    z = {"closeup": f"1.05+0.75*{ease}",
         "punch": f"1.30+0.35*pow(1-min(it/0.3,1),3)+0.30*{p}",
         "drift": f"1.45+0.12*{p}",
         "pullback": f"1.90-0.70*{ease}"}[kind]
    shake = "26*sin(it*95)*max(0,1-it/0.28)"
    cx, cy = f"({fx}*iw-iw/zoom/2)", f"({fy}*ih-ih/zoom/2)"
    if kind == "drift":  # slide in from the far side to the detail
        start = 0.0 if fx > 0.5 else 1.0
        cx = f"(({start}+({fx}-{start})*{ease})*iw-iw/zoom/2)"
    x = f"max(0,min(iw-iw/zoom,{cx}+{shake}))"
    y = f"max(0,min(ih-ih/zoom,{cy}))"
    return z, x, y


def story_timeline(plan: dict) -> dict:
    """Photo k shows from starts[k] to starts[k+1]; the end card from endAt to total. Cuts follow the voice."""
    starts = [0.0] + [round(STORY_VOICE_AT + c - 0.1, 3) for c in plan["cuts"]]
    total = round(plan["duration"], 3)
    return {"starts": starts, "endAt": starts[-1], "total": total}


def render_story(plan: dict, source_path, td: Path, out: Path) -> None:
    tl = story_timeline(plan)
    T, end_at, total, starts = STORY_XFADE, tl["endAt"], tl["total"], tl["starts"]
    shots = plan["shots"]
    clips = []
    # Each photo is decoded and resized ONCE to the working size. Animating the original straight from a
    # looped input decodes and resizes the full-size file on every frame: job photos (12-48 MP, some HEIC)
    # made the first live stories take over 20 minutes on the video server (Dec 14, 2026).
    still: dict[str, Path] = {}
    for sh in shots:
        if sh["sourceId"] not in still:
            f = td / f"still{len(still):02d}.png"
            _run(["ffmpeg", "-v", "error", "-y", "-i", str(source_path(sh["sourceId"])), "-frames:v", "1", "-vf",
                  f"scale={W * 2}:{H * 2}:force_original_aspect_ratio=increase:flags=lanczos,crop={W * 2}:{H * 2}", str(f)], timeout=300)
            still[sh["sourceId"]] = f
    for i, sh in enumerate(shots + [dict(shots[-1], motion="pullback")]):
        last = i == len(shots)
        if sh["fx"] < 0:
            sh = dict(sh, **dict(zip(("fx", "fy"), focus_point(still[sh["sourceId"]]))))
        dur = (total - end_at) if last else (starts[i + 1] - starts[i] + T)
        z, x, y = _story_motion(sh["motion"], dur, sh["fx"], sh["fy"])
        vf = (f"zoompan=z='{z}':x='{x}':y='{y}':d=1:s={W}x{H}:fps={FPS},{REEL_GRADE}"
              + (",eq=brightness=-0.22:saturation=0.8,gblur=sigma=6" if last else "") + ",format=yuv420p")
        o = td / f"s{i:02d}.mp4"
        _run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-framerate", str(FPS), "-i", str(still[sh["sourceId"]]), "-an", "-vf", vf,
              "-t", f"{dur:.4f}", "-r", str(FPS), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", str(o)])
        clips.append(o)
    # Moving transitions between photos (each one different).
    inputs, chain, prev = [], [], "[0:v]"
    for c in clips:
        inputs += ["-i", str(c)]
    for k in range(1, len(clips)):
        tr = STORY_TRANSITIONS[(k - 1) % len(STORY_TRANSITIONS)]
        lab = f"[x{k}]"
        chain.append(f"{prev}[{k}:v]xfade=transition={tr}:duration={T}:offset={starts[k]:.3f}{lab}")
        prev = lab
    base = td / "base.mp4"
    _run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(chain), "-map", prev,
          "-t", f"{total:.3f}", "-r", str(FPS), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", str(base)])

    bounce = r"\fscx40\fscy40\t(0,140,\fscx112\fscy112)\t(140,240,\fscx100\fscy100)"
    ass = ["[Script Info]", "ScriptType: v4.00+", f"PlayResX: {W}", f"PlayResY: {H}", "WrapStyle: 0", "", "[V4+ Styles]",
           "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
           f"Style: Big,{REEL_FONT},100,&H00FFFFFF,&H00FFFFFF,&H00000000,&H78000000,0,0,0,0,100,100,0,0,1,8,5,5,50,50,0,1",
           f"Style: Tag,{REEL_FONT},64,{REEL_GREEN},&H00FFFFFF,&H00000000,&H78000000,0,0,0,0,100,100,4,0,1,5,3,5,40,40,0,1",
           f"Style: End,{REEL_FONT},92,&H00FFFFFF,&H00FFFFFF,&H00000000,&H78000000,0,0,0,0,100,100,0,0,1,7,4,5,40,40,0,1",
           "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
           # The label slides in from the left and stays until the end card.
           f"Dialogue: 2,{_ts(0.1)},{_ts(end_at)},Tag,,0,0,0,,{{\\move(-300,420,540,420,0,260)}}{plan['label']}"]
    for i, sh in enumerate(shots):
        a = starts[i] + (0.15 if i else 0.25)
        b = starts[i + 1] - 0.05
        n = len(sh["lines"])
        for j, line in enumerate(sh["lines"]):
            size = min(108, int(980 / (0.6 * max(len(line), 1))))
            y = 1180 + (j - (n - 1) / 2) * size * 1.15
            col = f"\\c{REEL_GREEN}" if j == sh["green"] else ""
            ass.append(f"Dialogue: 1,{_ts(a + j * 0.18)},{_ts(b)},Big,,0,0,0,,"
                       f"{{\\pos(540,{int(y)})\\fs{size}{col}{bounce}\\fad(0,120)}}{line}")
    for j, line in enumerate(plan["endLines"]):
        col = f"\\c{REEL_GREEN}" if j == 0 else ""
        ass.append(f"Dialogue: 1,{_ts(end_at + 0.35 + j * 0.2)},{_ts(total)},End,,0,0,0,,"
                   f"{{\\pos(540,{1180 + j * 125}){col}{bounce}}}{line}")
    assp = td / "story.ass"
    assp.write_text("\n".join(ass) + "\n", encoding="utf-8")

    mus = td / "mix.wav"
    ph = plan["musicPhase"]
    # The voice on top, the music under it (louder before the voice starts and after it ends).
    vo_end = STORY_VOICE_AT + plan["voiceSeconds"]
    duck = f"volume='if(between(t,{STORY_VOICE_AT:.2f},{vo_end + 0.15:.2f}),{plan['musicVolume']},{min(1.0, plan['musicVolume'] * 3):.2f})':eval=frame"
    _run(["ffmpeg", "-v", "error", "-y", "-i", str(source_path(plan["voiceSourceId"])), "-i", str(source_path(plan["musicSourceId"])), "-filter_complex",
          f"[0:a]aresample=48000,aformat=channel_layouts=stereo,adelay={int(STORY_VOICE_AT * 1000)}:all=1[v];"
          f"[1:a]aresample=48000,aformat=channel_layouts=stereo,atrim={ph}:{ph + total:.3f},asetpts=PTS-STARTPTS,{duck},"
          f"afade=t=in:d=0.05,afade=t=out:st={total - 0.8:.3f}:d=0.8[m];"
          f"[v][m]amix=inputs=2:normalize=0:duration=longest,atrim=0:{total:.3f}[a]",
          "-map", "[a]", "-c:a", "pcm_s16le", str(mus)])

    logo = str(source_path(plan["logoSourceId"]))
    # Small logo bug through the tips; on the end card a big logo drops in with a bounce.
    drop = f"(t-{end_at})"
    fc = (f"[0:v]ass={esc(assp)}[c];[1:v]scale=150:150,format=rgba,colorchannelmixer=aa=0.92[bug];[2:v]scale=460:460,format=rgba[big];"
          f"[c][bug]overlay=W-w-40:250:enable='lt(t,{end_at})'[c2];"
          f"[c2][big]overlay=(W-w)/2:'560-220*max(0,1-{drop}/0.3)+28*sin(min({drop},0.6)*10.5)*max(0,1-{drop}/0.6)':"
          f"enable='gte(t,{end_at})'[v]")
    _run(["ffmpeg", "-v", "error", "-y", "-i", str(base), "-loop", "1", "-i", logo, "-loop", "1", "-i", logo, "-i", str(mus),
          "-filter_complex", fc, "-map", "[v]", "-map", "3:a", "-t", f"{total:.3f}", "-c:v", "libx264", "-preset", "slow",
          "-crf", "18", "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", str(FPS), "-c:a", "aac", "-b:a", "192k",
          "-ar", "48000", "-movflags", "+faststart", str(out)])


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
        self.db.execute("CREATE TABLE IF NOT EXISTS source_moments (id TEXT PRIMARY KEY, version INTEGER NOT NULL, scores TEXT NOT NULL)")
        # Where each reel's words and logos are (measure_reel), kept after the video itself is cleaned up.
        self.db.execute("CREATE TABLE IF NOT EXISTS layouts (id TEXT PRIMARY KEY, version INTEGER NOT NULL, layout TEXT NOT NULL)")
        # When a source was last read (frames, inspect, a render): the app frees the least recently used first.
        if "used" not in [r[1] for r in self.db.execute("PRAGMA table_info(sources)").fetchall()]:
            self.db.execute("ALTER TABLE sources ADD COLUMN used REAL")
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
        self.moment_workers = threading.BoundedSemaphore(2)
        self.layout_lock = threading.Lock()

    def source_path(self, sid: str) -> Path:
        return self.cfg.data / "sources" / sid

    def source_info(self, sid: str) -> dict | None:
        rows = self.store.q("SELECT info FROM sources WHERE id=?", (sid,))
        return json.loads(rows[0][0]) if rows else None

    def touch(self, *sids: str) -> None:
        now = time.time()
        for sid in sids:
            if isinstance(sid, str):
                self.store.q("UPDATE sources SET used=? WHERE id=?", (now, sid))

    # ------------------------------------------------------------ storage (Dec 10, 2026)
    # The app decides what may go (it knows which posts are live and what Drive holds);
    # the video server reports what it has and deletes only what is safe on its side.

    def storage(self) -> dict:
        du = shutil.disk_usage(self.cfg.data)
        size = lambda p: p.stat().st_size if p.is_file() else 0  # noqa: E731
        sources = [
            {"id": sid, "bytes": size(self.source_path(sid)), "created": created, "used": used or created,
             "isImage": bool(json.loads(info).get("isImage")), "isAudio": bool(json.loads(info).get("isAudio"))}
            for sid, info, created, used in self.store.q("SELECT id, info, created, used FROM sources")
        ]
        renders = [
            {"id": jid, "bytes": size(self.render_path(jid)), "created": created, "status": status,
             "published": bool(token), "outBytes": size(self.cfg.data / "out" / f"{token}.mp4") if token else 0}
            for jid, status, token, created in self.store.q("SELECT id, status, public_token, created FROM jobs")
            if status != "deleted"
        ]
        dirs = {d: sum(size(f) for f in (self.cfg.data / d).iterdir()) for d in ("sources", "renders", "out", "tmp")}
        return {"total": du.total, "used": du.used, "free": du.free, "percent": round(du.used / du.total * 100, 1),
                "dirs": dirs, "sources": sources, "renders": renders}

    def busy_sources(self) -> set[str]:
        """Sources a queued or running render still needs."""
        busy: set[str] = set()
        for (plan,) in self.store.q("SELECT plan FROM jobs WHERE status IN ('queued','rendering')"):
            p = json.loads(plan)
            busy.update(v for k, v in p.items() if k.endswith("SourceId") and isinstance(v, str))
            busy.update(x.get("sourceId") for x in p.get("shots", []) + p.get("clips", []))
        return busy

    def clean_tmp(self, older_than: float = 6 * 3600) -> int:
        """Work files left behind by a crash or restart."""
        freed, cutoff = 0, time.time() - older_than
        for f in (self.cfg.data / "tmp").iterdir():
            try:
                if f.stat().st_mtime < cutoff:
                    n = sum(x.stat().st_size for x in f.rglob("*") if x.is_file()) if f.is_dir() else f.stat().st_size
                    shutil.rmtree(f) if f.is_dir() else f.unlink()
                    freed += n
            except OSError:
                pass
        return freed

    def delete(self, sources=(), renders=(), outs=()) -> dict:
        """Frees space. A source a render is waiting for is kept; a public link is remade on the next publish."""
        busy = self.busy_sources()
        freed, done = self.clean_tmp(), {"sources": [], "renders": [], "outs": [], "kept": []}
        for sid in sources:
            if not (isinstance(sid, str) and ID_RE.match(sid)) or sid in busy:
                done["kept"].append(sid)
                continue
            f = self.source_path(sid)
            freed += f.stat().st_size if f.is_file() else 0
            f.unlink(missing_ok=True)
            self.store.q("DELETE FROM sources WHERE id=?", (sid,))
            self.store.q("DELETE FROM source_moments WHERE id=?", (sid,))
            done["sources"].append(sid)
        for jid in list(renders) + list(outs):
            if not (isinstance(jid, str) and ID_RE.match(jid)):
                continue
            rows = self.store.q("SELECT status, public_token FROM jobs WHERE id=?", (jid,))
            if not rows or rows[0][0] in ("queued", "rendering"):
                done["kept"].append(jid)
                continue
            token = rows[0][1]
            out = self.cfg.data / "out" / f"{token}.mp4" if token else None
            if out and out.is_file():
                freed += out.stat().st_size
                out.unlink()
            if jid in renders:
                f = self.render_path(jid)
                freed += f.stat().st_size if f.is_file() else 0
                f.unlink(missing_ok=True)
                self.store.q("UPDATE jobs SET status='deleted', updated=? WHERE id=?", (time.time(), jid))
                done["renders"].append(jid)
            else:
                done["outs"].append(jid)
        done["freed"] = freed
        done["percent"] = self.storage_percent()
        return done

    def storage_percent(self) -> float:
        du = shutil.disk_usage(self.cfg.data)
        return round(du.used / du.total * 100, 1)

    def add_source(self, tmp_file: Path) -> dict:
        info = probe(tmp_file)
        if info.get("isAudio") and info["duration"] >= 8:
            info.update(beat_grid(tmp_file))
        sid = secrets.token_urlsafe(18)
        shutil.move(str(tmp_file), self.source_path(sid))
        self.store.q("INSERT INTO sources (id, info, created) VALUES (?,?,?)", (sid, json.dumps(info), time.time()))
        return {"sourceId": sid, **info}

    def inspect(self, sid: str, crop: bool = True) -> dict:
        """Measures a source once (kept with the source), plus a zoom of any fixed logo or text."""
        info = self.source_info(sid)
        report = info.get("inspect")
        if not report or report.get("version") != 1:
            report = inspect_media(self.source_path(sid), info)
            info["inspect"] = report
            self.store.q("UPDATE sources SET info=? WHERE id=?", (json.dumps(info), sid))
        out = dict(report)
        if crop and report.get("overlay"):
            with tempfile.TemporaryDirectory(dir=self.cfg.data / "tmp") as td:
                out["overlayCrop"] = overlay_crop(self.source_path(sid), info, report["overlay"], Path(td))
        return out

    def moments(self, sid: str, info: dict) -> list[dict] | None:
        if info.get("isImage") or info.get("isAudio"):
            return None
        rows = self.store.q("SELECT scores FROM source_moments WHERE id=? AND version=?", (sid, MOMENTS_VERSION))
        if rows:
            return json.loads(rows[0][0])
        if not self.moment_workers.acquire(timeout=1):
            return None
        try:
            scores = measure_moments(self.source_path(sid), self.cfg.data / "tmp")
            if scores is not None:
                self.store.q("INSERT OR REPLACE INTO source_moments SELECT id, ?, ? FROM sources WHERE id=?",
                             (MOMENTS_VERSION, json.dumps(scores), sid))
            return scores
        finally:
            self.moment_workers.release()

    def submit(self, plan: dict) -> str:
        if plan.get("kind") == "marva_story":
            clean = validate_story(plan, self.source_info)
            problem = voice_check(self.source_path(clean["voiceSourceId"]), clean["voiceSeconds"])
            if problem:
                raise PlanError(f"voiceSourceId: {problem}")
            self.touch(clean["voiceSourceId"], clean["musicSourceId"], clean["logoSourceId"], *[x["sourceId"] for x in clean["shots"]])
            jid = secrets.token_urlsafe(18)
            now = time.time()
            self.store.q("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)", (jid, json.dumps(clean), "queued", None, None, now, now))
            self.wake.set()
            return jid
        if plan.get("kind") == "marva_reel":
            clean = validate_reel(plan, self.source_info)
            problem = voice_check(self.source_path(clean["voiceSourceId"]), clean["voiceSeconds"])
            if problem:
                raise PlanError(f"voiceSourceId: {problem}")
            self.touch(*[v for k, v in clean.items() if k.endswith("SourceId")], *[x["sourceId"] for x in clean.get("shots", [])])
            jid = secrets.token_urlsafe(18)
            now = time.time()
            self.store.q("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)", (jid, json.dumps(clean), "queued", None, None, now, now))
            self.wake.set()
            return jid
        clean = validate_plan(plan, lambda s: self.source_info(s) is not None)
        for c in clean["clips"]:
            info = self.source_info(c["sourceId"])
            if not info.get("isImage") and c["end"] > info["duration"] + 0.05:
                raise PlanError("A clip runs past the end of its video.")
        self.touch(*[c["sourceId"] for c in clean["clips"]])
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

    def layout(self, jid: str) -> dict | None:
        """Where a finished reel's words and logos are. Measured once and kept; None for anything but a finished Marva reel."""
        rows = self.store.q("SELECT status, plan FROM jobs WHERE id=?", (jid,))
        plan = json.loads(rows[0][1]) if rows else {}
        if plan.get("kind") != "marva_reel" or rows[0][0] not in ("done", "deleted"):
            return None
        with self.layout_lock:
            kept = self.store.q("SELECT layout FROM layouts WHERE id=? AND version=?", (jid, LAYOUT_VERSION))
            if kept:
                return json.loads(kept[0][0])
            if not self.source_path(plan["logoSourceId"]).is_file():
                return None
            with tempfile.TemporaryDirectory(dir=self.cfg.data / "tmp") as td:
                found = measure_reel(plan, self.source_path, Path(td))
            self.store.q("INSERT OR REPLACE INTO layouts VALUES (?,?,?)", (jid, LAYOUT_VERSION, json.dumps(found)))
            return found

    def relayout(self, jid: str, layout) -> str:
        """The same finished reel (shots, cuts, voice, music and words) with its words and logos in other places, as a new job."""
        rows = self.store.q("SELECT status, plan FROM jobs WHERE id=?", (jid,))
        plan = json.loads(rows[0][1]) if rows else {}
        if plan.get("kind") != "marva_reel" or rows[0][0] != "done":
            raise PlanError("Only a finished Marva reel can have its words moved.")
        used = [v for k, v in plan.items() if k.endswith("SourceId")] + [x["sourceId"] for x in plan["shots"]]
        if not all(self.source_path(sid).is_file() for sid in used):
            raise PlanError("Some of this reel's clips were cleaned up from the video server. Make the reel again first.")
        problem = voice_check(self.source_path(plan["voiceSourceId"]), plan["voiceSeconds"])
        if problem:
            raise PlanError(f"voiceSourceId: {problem}")
        plan.pop("layout", None)
        clean = validate_layout(layout)
        if clean:
            plan["layout"] = clean
        self.touch(*used)
        new = secrets.token_urlsafe(18)
        now = time.time()
        self.store.q("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)", (new, json.dumps(plan), "queued", None, None, now, now))
        self.wake.set()
        return new

    def publish_photo(self, sid: str, fit: str | None = None) -> str:
        """After approval: a clean JPEG copy (resized, no EXIF/GPS) at a random public URL.

        fit="instagram" centre-crops to the shapes Instagram's API accepts (4:5 tall to 1.91:1 wide);
        a phone's 3:4 photo is otherwise refused.
        """
        info = self.source_info(sid)
        if not info or not info.get("isImage"):
            raise PlanError("Only a photo source can be published this way.")
        self.touch(sid)
        token = secrets.token_hex(16)
        dest = self.cfg.data / "out" / f"{token}.jpg"
        res = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(self.source_path(sid)),
             "-vf", ("crop=w='min(iw,trunc(ih*1.91))':h='min(ih,trunc(iw*5/4))'," if fit == "instagram" else "")
             + "scale='min(2048,iw)':-2", "-map_metadata", "-1", "-q:v", "3", "-frames:v", "1", str(dest)],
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
            raise PlanError("This video was cleaned up from the video server." if j and j["status"] == "deleted" else "Only a finished video can be published.")
        if j["publicUrl"]:
            out = self.cfg.data / "out" / f"{j['publicUrl'].rsplit('/', 1)[1]}"
            if not out.is_file():  # its public copy was cleaned up after posting: same link again
                shutil.copyfile(self.render_path(jid), out)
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
            if plan.get("kind") in ("marva_reel", "marva_story"):
                with tempfile.TemporaryDirectory(dir=self.cfg.data / "tmp") as td:
                    out = Path(td) / "out.mp4"
                    (render_story if plan["kind"] == "marva_story" else render_reel)(plan, self.source_path, Path(td), out)
                    shutil.move(str(out), self.render_path(jid))
                self.store.q("UPDATE jobs SET status='done', updated=? WHERE id=?", (time.time(), jid))
                try:
                    self.layout(jid)  # measured now, so the check page opens at once; the reel is fine without it
                except Exception as e:  # noqa: BLE001
                    print(f"layout {jid}: {e}", flush=True)
                return True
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

        def send_preview(self, path: Path):
            """The private preview, in parts when asked: jumping to a moment (and any playback on iPhone) needs byte ranges."""
            m = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range") or "")
            size = path.stat().st_size if path.is_file() else 0
            if not m or not size:
                return self.send_file(path)
            a, b = int(m.group(1)), min(int(m.group(2) or size - 1), size - 1)
            self.send_response(206 if a <= b else 416)
            self.send_header("Content-Range", f"bytes {a}-{b}/{size}" if a <= b else f"bytes */{size}")
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(max(0, b - a + 1)))
            self.end_headers()
            try:
                with path.open("rb") as f:
                    f.seek(a)
                    left = b - a + 1
                    while left > 0 and (part := f.read(min(1 << 20, left))):
                        self.wfile.write(part)
                        left -= len(part)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the viewer jumped somewhere else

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
                return self.send_json(200, {"ok": True, "version": 2, "features": ["inspect", "storage", "moments", "voicecheck", "story", "layout"], "commit": deployed_commit()})
            m = re.fullmatch(r"/out/([0-9a-f]{32})\.(mp4|jpg)", path)
            if m:
                return self.send_file(r.cfg.data / "out" / f"{m.group(1)}.{m.group(2)}")
            if not self.authed(b""):
                return
            if path == "/storage":
                return self.send_json(200, r.storage())
            m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})", path)
            if m:
                j = r.job(m.group(1))
                return self.send_json(200, j) if j else self.send_json(404, {"error": "no such job"})
            m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})/layout", path)
            if m:
                try:
                    return self.send_json(200, {"layout": r.layout(m.group(1))})
                except (RuntimeError, OSError, subprocess.SubprocessError) as e:
                    print(f"layout {m.group(1)}: {e}", flush=True)
                    return self.send_json(500, {"error": "The words and logos could not be measured."})
            m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})/preview", path)
            if m:
                return self.send_preview(r.render_path(m.group(1)))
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
                    r.touch(sid)
                    with tempfile.TemporaryDirectory(dir=r.cfg.data / "tmp") as td:
                        frames = extract_frames(r.source_path(sid), info["duration"], int(data.get("count", 8)), Path(td))
                    return self.send_json(200, {"frames": frames})
                if self.path == "/inspect":
                    sid = str(data.get("sourceId", ""))
                    info = r.source_info(sid) if ID_RE.match(sid) else None
                    if not info:
                        return self.send_json(404, {"error": "no such source"})
                    r.touch(sid)
                    return self.send_json(200, r.inspect(sid, bool(data.get("crop", True))))
                if self.path == "/moments":
                    sid = str(data.get("sourceId", ""))
                    info = r.source_info(sid) if ID_RE.match(sid) else None
                    if not info:
                        return self.send_json(404, {"error": "no such source"})
                    return self.send_json(200, {"moments": r.moments(sid, info)})
                if self.path == "/storage/delete":
                    lists = {k: [x for x in data.get(k, []) if isinstance(x, str)][:5000] for k in ("sources", "renders", "outs")}
                    return self.send_json(200, r.delete(**lists))
                if self.path == "/jobs":
                    return self.send_json(202, {"jobId": r.submit(data)})
                m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})/relayout", self.path)
                if m:
                    return self.send_json(202, {"jobId": r.relayout(m.group(1), data.get("layout") if isinstance(data, dict) else None)})
                m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{16,64})/publish", self.path)
                if m:
                    return self.send_json(200, {"publicUrl": r.publish(m.group(1))})
                m = re.fullmatch(r"/sources/([A-Za-z0-9_-]{16,64})/publish", self.path)
                if m:
                    fit = data.get("fit") if isinstance(data, dict) else None
                    return self.send_json(200, {"publicUrl": r.publish_photo(m.group(1), fit if fit == "instagram" else None)})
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
