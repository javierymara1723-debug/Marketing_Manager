# Renderer v2 (VPS)

Turns a clip plan into a vertical 1080x1920 MP4 with blurred fill, normalized audio and burned-in
captions. Python standard library plus ffmpeg; no Docker, no OpenAI.

It replaces the old renderer on `video.marvaroofing.com` but keeps the same VPS and domain. The
new service listens on `127.0.0.1:8090`; nginx proxies to it. The old service is left in place
(stopped, not deleted) until the new app is live.

## API (all signed except `/health` and `/out/*`)

| Call | What it does |
|---|---|
| `PUT /sources` | Upload a source file. Signature covers the `X-Marva-Body-Sha256` header; the body is checked against it. |
| `POST /frames` `{sourceId, count}` | JPEG frames (base64) for Claude to judge. |
| `POST /inspect` `{sourceId}` | Quality and already-edited measures (size, fps, bitrate, dark/blur/shake, hard cuts, soundtrack loudness, fixed logo box + zoomed crop). Kept with the source. |
| `POST /moments` `{sourceId}` | Per-second picture quality and action scores for choosing fresh sections of a video. Cached with the source. |
| `POST /jobs` `{clips:[{sourceId,start,end}], captions:[{text,start,end}]}` | Queue a render. 1–12 clips, 90 s max. Photos become still clips. |
| `GET /jobs/<id>` | Status: queued, rendering, done, failed. |
| `GET /jobs/<id>/preview` | The private MP4 for the approval screen. |
| `POST /jobs/<id>/publish` | After approval: copies the MP4 to `/out/<128-bit token>.mp4` and returns its public URL for Metricool. |
| `GET /sources/<id>/preview`, `POST /sources/<id>/publish` | Same for a single photo; the public copy is a resized JPEG with EXIF and GPS removed. |

Signature: `hex(HMAC-SHA256(RENDERER_SECRET, METHOD\nPATH\nUNIX_TIME\nNONCE\nsha256hex(BODY)))` in
`X-Marva-Signature`, with `X-Marva-Time` and `X-Marva-Nonce`. Requests older than 5 minutes or with
a reused nonce are refused.

## Install (on the VPS, with the owner's OK)

```
sudo useradd --system marva-renderer
sudo mkdir -p /opt/marva-renderer /srv/marva-renderer && sudo chown marva-renderer /srv/marva-renderer
sudo cp renderer.py /opt/marva-renderer/
sudo install -m 600 /dev/null /etc/marva-renderer.env   # RENDERER_SECRET=..., PUBLIC_BASE=https://video.marvaroofing.com
sudo cp marva-renderer.service /etc/systemd/system/ && sudo systemctl enable --now marva-renderer
```

nginx: `client_max_body_size 1g;` and `proxy_request_buffering off;` for `/sources`.

## Tests

`python3 -m unittest test_renderer` renders real files with ffmpeg (about 10 seconds).
