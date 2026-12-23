"""Run: python3 -m unittest test_renderer  (needs ffmpeg; renders real files)."""
import hashlib
import json
import secrets
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import renderer as R

SECRET = "s" * 40


class Client:
    def __init__(self, base):
        self.base = base

    def req(self, method, path, body=b"", sign_body=None, headers=None, raw=False):
        ts, nonce = str(int(time.time())), secrets.token_hex(8)
        sig = R.sign(SECRET.encode(), method, path, ts, nonce, body if sign_body is None else sign_body)
        h = {"X-Marva-Time": ts, "X-Marva-Nonce": nonce, "X-Marva-Signature": sig, **(headers or {})}
        rq = urllib.request.Request(self.base + path, data=body if method != "GET" else None, method=method, headers=h)
        try:
            with urllib.request.urlopen(rq) as res:
                data = res.read()
                return res.status, (data if raw else json.loads(data))
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def upload(self, path: Path):
        data = path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        return self.req("PUT", "/sources", data, sign_body=digest.encode(), headers={"X-Marva-Body-Sha256": digest})


def make_media(tmp: Path):
    v1, v2, img = tmp / "a.mp4", tmp / "b.mp4", tmp / "c.jpg"
    run = lambda *a: subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *a], check=True)  # noqa: E731
    run("-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=440",
        "-t", "4", "-c:v", "libx264", "-c:a", "aac", "-shortest", str(v1))
    run("-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=24", "-t", "3", "-c:v", "libx264", str(v2))  # no audio
    run("-f", "lavfi", "-i", "smptebars=size=800x600", "-frames:v", "1", str(img))
    return v1, v2, img


class RendererTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        cfg = R.Config({"RENDERER_SECRET": SECRET, "DATA_DIR": str(cls.tmp / "data"), "PORT": "0",
                        "PUBLIC_BASE": "https://video.example"})
        cls.r = R.Renderer(cfg)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), R.make_handler(cls.r, R.NonceCache()))
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.c = Client(f"http://127.0.0.1:{cls.server.server_address[1]}")
        cls.media = make_media(cls.tmp)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def test_health_reports_deployed_commit(self):
        self.assertIsInstance(R.deployed_commit(), str)
        self.assertTrue(R.deployed_commit())

    def test_signature_rules(self):
        n = R.NonceCache()
        h = lambda ts, nonce, sig: {"X-Marva-Time": ts, "X-Marva-Nonce": nonce, "X-Marva-Signature": sig}  # noqa: E731
        now = 1_800_000_000
        good = R.sign(b"k", "POST", "/jobs", str(now), "n1", b"{}")
        self.assertIsNone(R.verify(b"k", n, "POST", "/jobs", h(str(now), "n1", good), b"{}", now))
        self.assertEqual(R.verify(b"k", n, "POST", "/jobs", h(str(now), "n1", good), b"{}", now), "replayed request")
        self.assertEqual(R.verify(b"k", n, "POST", "/jobs", h(str(now), "n2", good), b"{x}", now), "bad signature")
        self.assertEqual(R.verify(b"k", n, "POST", "/jobs", h(str(now - 999), "n3", good), b"{}", now), "stale request")
        status, _ = self.c.req("GET", "/jobs/abcdefghijklmnopqrst", headers={"X-Marva-Signature": "nope"})
        self.assertEqual(status, 401)

    def test_plan_validation(self):
        ok = lambda s: True  # noqa: E731
        sid = "a" * 24
        with self.assertRaises(R.PlanError):
            R.validate_plan({"clips": []}, ok)
        with self.assertRaises(R.PlanError):
            R.validate_plan({"clips": [{"sourceId": sid, "start": 0, "end": 91}]}, ok)
        with self.assertRaises(R.PlanError):
            R.validate_plan({"clips": [{"sourceId": "../etc/passwd", "end": 2}]}, ok)
        with self.assertRaises(R.PlanError):
            R.validate_plan({"clips": [{"sourceId": sid, "end": 2}], "captions": [{"text": "x", "start": 1, "end": 5}]}, ok)

    def test_moments_score_the_full_video_and_cache_the_result(self):
        path = self.tmp / "dark-then-action.mp4"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=black:s=180x320:r=24:d=2",
                        "-f", "lavfi", "-i", "testsrc2=s=180x320:r=24:d=2",
                        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[out]", "-map", "[out]", "-c:v", "libx264", str(path)],
                       check=True)
        status, uploaded = self.c.upload(path)
        self.assertEqual(status, 201, uploaded)
        sid = uploaded["sourceId"]
        body = json.dumps({"sourceId": sid}).encode()
        self.assertEqual(self.c.req("POST", "/moments", body, headers={"X-Marva-Signature": "nope"})[0], 401)
        status, report = self.c.req("POST", "/moments", body)
        self.assertEqual(status, 200)
        moments = report["moments"]
        self.assertEqual([m["second"] for m in moments], [0, 1, 2, 3])
        self.assertGreater(moments[-1]["quality"], moments[0]["quality"])
        self.assertGreater(moments[-1]["action"], moments[0]["action"])
        cached = self.r.store.q("SELECT scores FROM source_moments WHERE id=?", (sid,))
        self.assertEqual(json.loads(cached[0][0]), moments)
        self.assertEqual(self.c.req("POST", "/moments", body), (200, report))
        self.r.delete(sources=[sid])
        self.assertEqual(self.r.store.q("SELECT scores FROM source_moments WHERE id=?", (sid,)), [])
        self.assertEqual(self.c.req("POST", "/moments", body)[0], 404)

    def test_full_reel_photo_and_two_videos(self):
        v1, v2, img = self.media
        ids = []
        for f in (v1, v2, img):
            status, data = self.c.upload(f)
            self.assertEqual(status, 201, data)
            ids.append(data["sourceId"])
        self.assertTrue(self.r.source_info(ids[2])["isImage"])
        status, frames = self.c.req("POST", "/frames", json.dumps({"sourceId": ids[0], "count": 3}).encode())
        self.assertEqual((status, len(frames["frames"])), (200, 3))
        status, rep = self.c.req("POST", "/inspect", json.dumps({"sourceId": ids[0]}).encode())
        self.assertEqual((status, rep["width"], rep["height"]), (200, 1280, 720))
        self.assertEqual(self.r.source_info(ids[0])["inspect"]["width"], 1280)  # kept with the source
        status, rep = self.c.req("POST", "/inspect", json.dumps({"sourceId": ids[2]}).encode())
        self.assertEqual((status, rep["isImage"], rep["width"]), (200, True, 800))
        self.assertEqual(self.c.req("POST", "/inspect", json.dumps({"sourceId": "x" * 20}).encode())[0], 404)
        plan = {
            "clips": [
                {"sourceId": ids[0], "start": 0.5, "end": 2.5},
                {"sourceId": ids[1], "start": 0, "end": 2},
                {"sourceId": ids[2], "start": 0, "end": 1.5},
            ],
            "captions": [{"text": "Ridge vents let your attic breathe: it's how hot air gets out", "start": 0, "end": 3}],
        }
        status, data = self.c.req("POST", "/jobs", json.dumps(plan).encode())
        self.assertEqual(status, 202, data)
        jid = data["jobId"]
        status, job = self.c.req("POST", f"/jobs/{jid}/publish", b"")
        self.assertEqual(status, 422)  # not rendered yet
        while self.r.run_one():
            pass
        status, job = self.c.req("GET", f"/jobs/{jid}")
        self.assertEqual(job["status"], "done", job)
        self.assertIsNone(job["publicUrl"])
        info = R.probe(self.r.render_path(jid))
        self.assertEqual((info["width"], info["height"], info["hasAudio"]), (1080, 1920, True))
        self.assertAlmostEqual(info["duration"], 5.5, delta=0.2)
        status, pub = self.c.req("POST", f"/jobs/{jid}/publish", b"")
        self.assertEqual(status, 200)
        self.assertRegex(pub["publicUrl"], r"^https://video\.example/out/[0-9a-f]{32}\.mp4$")
        token_path = "/out/" + pub["publicUrl"].rsplit("/", 1)[1]
        with urllib.request.urlopen(self.c.base + token_path) as res:
            self.assertEqual(res.headers["Content-Type"], "video/mp4")

    def test_storage_report_and_cleanup(self):
        v1, v2, _ = self.media
        a = self.c.upload(v1)[1]["sourceId"]
        b = self.c.upload(v2)[1]["sourceId"]
        status, st = self.c.req("GET", "/storage")
        self.assertEqual(status, 200)
        self.assertTrue(0 < st["percent"] <= 100)
        row = next(x for x in st["sources"] if x["id"] == a)
        self.assertGreater(row["bytes"], 0)
        # A finished, published render: its public copy can go and comes back on the next publish.
        jid = self.c.req("POST", "/jobs", json.dumps({"clips": [{"sourceId": a, "start": 0, "end": 2}], "captions": []}).encode())[1]["jobId"]
        while self.r.run_one():
            pass
        url = self.c.req("POST", f"/jobs/{jid}/publish", b"")[1]["publicUrl"]
        out = self.r.cfg.data / "out" / url.rsplit("/", 1)[1]
        status, done = self.c.req("POST", "/storage/delete", json.dumps({"outs": [jid]}).encode())
        self.assertEqual((status, done["outs"]), (200, [jid]))
        self.assertFalse(out.exists())
        self.assertEqual(self.c.req("POST", f"/jobs/{jid}/publish", b"")[1]["publicUrl"], url)
        self.assertTrue(out.exists())
        # A source a waiting render needs is kept; the other one goes.
        queued = self.c.req("POST", "/jobs", json.dumps({"clips": [{"sourceId": b, "start": 0, "end": 1}], "captions": []}).encode())[1]["jobId"]
        done = self.c.req("POST", "/storage/delete", json.dumps({"sources": [a, b], "renders": [jid]}).encode())[1]
        self.assertEqual((done["sources"], done["renders"]), ([a], [jid]))
        self.assertIn(b, done["kept"])
        self.assertIsNone(self.r.source_info(a))
        self.assertFalse(self.r.render_path(jid).exists())
        self.assertEqual(self.c.req("GET", f"/jobs/{jid}")[1]["status"], "deleted")
        self.assertEqual(self.c.req("POST", f"/jobs/{jid}/publish", b"")[0], 422)
        self.assertNotIn(jid, [x["id"] for x in self.c.req("GET", "/storage")[1]["renders"]])
        while self.r.run_one():
            pass
        self.assertEqual(self.c.req("GET", f"/jobs/{queued}")[1]["status"], "done")

    def test_photo_publish_strips_metadata(self):
        _, _, img = self.media
        status, data = self.c.upload(img)
        sid = data["sourceId"]
        status, prev = self.c.req("GET", f"/sources/{sid}/preview", raw=True)
        self.assertEqual(status, 200)
        self.assertEqual(prev[:2], b"\xff\xd8")
        status, pub = self.c.req("POST", f"/sources/{sid}/publish", b"")
        self.assertEqual(status, 200, pub)
        self.assertRegex(pub["publicUrl"], r"/out/[0-9a-f]{32}\.jpg$")
        with urllib.request.urlopen(self.c.base + "/out/" + pub["publicUrl"].rsplit("/", 1)[1]) as res:
            self.assertEqual(res.headers["Content-Type"], "image/jpeg")

    def test_photo_publish_instagram_fit(self):
        # A phone's 3:4 portrait photo is cropped to 4:5; anything already allowed keeps its shape.
        tall = self.tmp / "tall.jpg"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:size=600x800",
                        "-frames:v", "1", str(tall)], check=True)
        status, data = self.c.upload(tall)
        sid = data["sourceId"]
        status, pub = self.c.req("POST", f"/sources/{sid}/publish", json.dumps({"fit": "instagram"}).encode())
        self.assertEqual(status, 200, pub)
        out = self.r.cfg.data / "out" / pub["publicUrl"].rsplit("/", 1)[1]
        info = R.probe(out)
        self.assertEqual((info["width"], info["height"]), (600, 750))
        status, pub = self.c.req("POST", f"/sources/{sid}/publish", b"")
        info = R.probe(self.r.cfg.data / "out" / pub["publicUrl"].rsplit("/", 1)[1])
        self.assertEqual((info["width"], info["height"]), (600, 800))

    def test_marva_reel(self):
        v1, v2, img = self.media
        run = lambda *a: subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *a], check=True)  # noqa: E731
        wavs = {}
        for name, freq, secs in (("intro", 300, 1.5), ("outro", 500, 1.2), ("voice", 700, 6), ("music", 200, 20)):
            f = self.tmp / f"{name}.wav"
            run("-f", "lavfi", "-i", f"sine=frequency={freq}:duration={secs}", str(f))
            wavs[name] = f
        logo = self.tmp / "logo.png"
        run("-f", "lavfi", "-i", "color=c=green:size=300x300", "-frames:v", "1", str(logo))
        ids = {}
        for k, f in [*wavs.items(), ("logo", logo), ("a", v1), ("b", v2), ("img", img)]:
            status, data = self.c.upload(f)
            self.assertEqual(status, 201, (k, data))
            ids[k] = data["sourceId"]
        self.assertTrue(self.r.source_info(ids["voice"])["isAudio"])
        shots = [{"sourceId": ids["a"], "start": 0, "motion": "punch", "flash": True},
                 {"sourceId": ids["b"], "start": 0.2, "motion": "pushin"},
                 {"sourceId": ids["img"], "start": 0, "motion": "panleft", "speed": 0.5},
                 {"sourceId": ids["a"], "start": 1, "motion": "punchin", "flash": True},
                 {"sourceId": ids["b"], "start": 0, "motion": "pullout"}]
        plan = {"kind": "marva_reel", "introSourceId": ids["intro"], "outroSourceId": ids["outro"],
                "voiceSourceId": ids["voice"], "musicSourceId": ids["music"], "logoSourceId": ids["logo"],
                "beatPeriod": 0.4, "shots": shots, "cuts": [2.0, 4.0],
                "words": [[0.1, 0.5, "HOW"], [0.5, 0.9, "A"], [0.9, 1.5, "ROOF"], [4.5, 5.5, "WORKS"]],
                "hook": "HOW A ROOF\nWORKS"}
        bad = dict(plan, cuts=[2.0])
        status, _ = self.c.req("POST", "/jobs", json.dumps(bad).encode())
        self.assertEqual(status, 422)
        # A reel is never made without a voice over: a silent track (like the Dec 11-13, 2026 timing track) is refused.
        quiet = self.tmp / "quiet.wav"
        run("-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "12", "-c:a", "pcm_s16le", str(quiet))
        blip = self.tmp / "blip.wav"  # one second of sound in twelve is not a voice over either
        run("-f", "lavfi", "-i", "sine=frequency=700:duration=1", "-af", "apad=whole_dur=12", str(blip))
        for f in (quiet, blip):
            status, up = self.c.upload(f)
            self.assertEqual(status, 201, up)
            status, data = self.c.req("POST", "/jobs", json.dumps(dict(plan, voiceSourceId=up["sourceId"])).encode())
            self.assertEqual(status, 422, data)
            self.assertIn("never made without a voice over", json.dumps(data))
        self.assertIsNone(R.voice_check(wavs["voice"], 6))
        status, data = self.c.req("POST", "/jobs", json.dumps(plan).encode())
        self.assertEqual(status, 202, data)
        while self.r.run_one():
            pass
        status, job = self.c.req("GET", f"/jobs/{data['jobId']}")
        self.assertEqual(job["status"], "done", job)
        info = R.probe(self.r.render_path(data["jobId"]))
        self.assertEqual((info["width"], info["height"], info["hasAudio"]), (1080, 1920, True))
        self.assertAlmostEqual(info["duration"], 1.5 + 0.12 + 6 + 0.25 + 1.2, delta=0.3)
        a = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration",
                            "-of", "csv=p=0", str(self.r.render_path(data["jobId"]))], capture_output=True, text=True)
        self.assertAlmostEqual(float(a.stdout.strip()), info["duration"], delta=0.3)  # audio not sped up

    def _ink_on(self, jid, frame):
        """Box of the pure white and black pixels on one frame of the finished video, in pixels."""
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(self.r.render_path(jid)), "-vf", f"select=eq(n\\,{frame}),format=gray",
                              "-frames:v", "1", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
        import numpy as np
        g = np.frombuffer(raw, dtype=np.uint8).reshape(R.H, R.W)
        ys, xs = np.where((g > 225) | (g < 30))
        return [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]

    def test_measured_layout_matches_the_finished_video(self):
        """The boxes the Studio checks are where the words and logos really are in the rendered file, also after a move."""
        run = lambda *a: subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *a], check=True)  # noqa: E731
        ids = {}
        for name, src, secs in (("intro", "sine=300", 1.5), ("outro", "sine=500", 1.2), ("voice", "sine=700", 5), ("music", "sine=200", 20),
                                ("clip", "color=c=gray:s=1080x1920:r=30", 4)):
            f = self.tmp / f"plain-{name}.{'mp4' if name == 'clip' else 'wav'}"
            run("-f", "lavfi", "-i", src, "-t", str(secs), str(f))
            ids[name] = self.c.upload(f)[1]["sourceId"]
        logo = self.tmp / "white.png"
        run("-f", "lavfi", "-i", "color=c=white:size=300x300", "-frames:v", "1", str(logo))
        ids["logo"] = self.c.upload(logo)[1]["sourceId"]
        plan = {"kind": "marva_reel", **{f"{k}SourceId": ids[k] for k in ("intro", "outro", "voice", "music", "logo")},
                "beatPeriod": 0.5, "cuts": [2.5], "shots": [{"sourceId": ids["clip"], "start": 0, "motion": "pushin"}] * 4,
                "words": [[0.2, 0.6, "GETS"], [0.6, 1.0, "LOCKED"], [1.0, 1.6, "DOWN."], [3.0, 3.6, "CALL"], [3.6, 4.4, "MARVA"]],
                "hook": "HOW A ROOF\nWORKS", "hookUntil": 1.8}
        status, data = self.c.req("POST", "/jobs", json.dumps(plan).encode())
        self.assertEqual(status, 202, data)
        self.assertEqual(self.c.req("GET", f"/jobs/{data['jobId']}/layout"), (200, {"layout": None}))  # not finished yet
        while self.r.run_one():
            pass
        first = data["jobId"]
        for bad in ({"sticker": {"dy": 0.1}}, {"logo": {"dy": 2}}, {"logo": {"scale": 3}}, {"logo": "up"}):
            self.assertEqual(self.c.req("POST", f"/jobs/{first}/relayout", json.dumps({"layout": bad}).encode())[0], 422, bad)
        moves = {"captions": {"dy": -0.07}, "logo": {"dx": -0.03, "dy": 0.07, "scale": 0.8}, "hook": {"dy": 0.1}, "end": {"dy": -0.06, "scale": 0.9}}
        status, data = self.c.req("POST", f"/jobs/{first}/relayout", json.dumps({"layout": moves}).encode())
        self.assertEqual(status, 202, data)
        while self.r.run_one():
            pass
        boxes = {}
        for jid in (first, data["jobId"]):
            self.assertEqual(self.c.req("GET", f"/jobs/{jid}")[1]["status"], "done")
            layout = self.c.req("GET", f"/jobs/{jid}/layout")[1]["layout"]
            boxes[jid] = {(i["element"], i["text"]): i["runs"][-1][2:] for i in layout["items"]}
            self.assertEqual([i["text"] for i in layout["items"] if i["element"] == "caption"], ["GETS LOCKED DOWN.", "CALL MARVA"])
            # Intro, pop-in, first caption, second caption, logo dropping in, end card.
            for t in (0.0, 0.1, 1.0, 2.9, 5.2, 7.0, 7.6):
                frame = round(t * R.FPS)
                at = [r[2:] for i in layout["items"] for r in i["runs"] if r[0] - 0.001 <= frame / R.FPS < r[1] - 0.001]
                if not at:
                    continue
                want = [min(b[0] for b in at) * R.W, min(b[1] for b in at) * R.H, max(b[2] for b in at) * R.W, max(b[3] for b in at) * R.H]
                got = self._ink_on(jid, frame)
                for a, b in zip(want, got):
                    self.assertAlmostEqual(a, b, delta=9, msg=f"{t}s wanted {want} got {got}")
        old, new = boxes[first], boxes[data["jobId"]]
        self.assertAlmostEqual(new[("caption", "CALL MARVA")][3], old[("caption", "CALL MARVA")][3] - 0.07, delta=0.002)
        self.assertAlmostEqual(new[("logo", "Marva logo")][1], old[("logo", "Marva logo")][1] + 0.07, delta=0.002)
        self.assertAlmostEqual(new[("logo", "Marva logo")][2], old[("logo", "Marva logo")][2] - 0.03, delta=0.002)
        # Jumping to a moment in the preview asks for part of the file.
        path = f"/jobs/{first}/preview"
        whole = self.r.render_path(first).read_bytes()
        ts, nonce = str(int(time.time())), secrets.token_hex(8)
        rq = urllib.request.Request(self.c.base + path, headers={
            "Range": "bytes=100-299", "X-Marva-Time": ts, "X-Marva-Nonce": nonce, "X-Marva-Signature": R.sign(SECRET.encode(), "GET", path, ts, nonce, b"")})
        with urllib.request.urlopen(rq) as res:
            self.assertEqual((res.status, res.headers["Content-Range"], res.read()), (206, f"bytes 100-299/{len(whole)}", whole[100:300]))

    def test_marva_story_is_made_of_photos(self):
        # George, Dec 14 2026: stories are made of photos (not video), very animated, close-ups,
        # and they have a voice over like reels ("they are just not that good without it").
        v1, v2, img = self.media
        run = lambda *a: subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *a], check=True)  # noqa: E731
        music, logo, voice = self.tmp / "smusic.wav", self.tmp / "slogo.png", self.tmp / "svoice.wav"
        run("-f", "lavfi", "-i", "sine=frequency=220:duration=30", str(music))
        run("-f", "lavfi", "-i", "sine=frequency=700:duration=8", str(voice))
        run("-f", "lavfi", "-i", "color=c=green:size=300x300", "-frames:v", "1", str(logo))
        quiet = self.tmp / "squiet.wav"
        run("-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "8", "-c:a", "pcm_s16le", str(quiet))
        photos = []
        for i, c in enumerate(("red", "blue", "orange")):
            f = self.tmp / f"p{i}.jpg"
            run("-f", "lavfi", "-i", f"color=c={c}:size=1080x1350", "-frames:v", "1", str(f))
            photos.append(f)
        ids = {}
        for k, f in [("music", music), ("logo", logo), ("voice", voice), ("quiet", quiet), ("v", v1),
                     *[(f"p{i}", p) for i, p in enumerate(photos)]]:
            status, data = self.c.upload(f)
            self.assertEqual(status, 201, (k, data))
            ids[k] = data["sourceId"]
        shots = [{"sourceId": ids["p0"], "fx": 0.3, "fy": 0.7, "motion": "punch", "lines": ["IS YOUR ROOF", "HIDING DAMAGE?"], "green": 1},
                 {"sourceId": ids["p1"], "fx": 0.6, "fy": 0.6, "motion": "closeup", "lines": ["CURLED SHINGLES?"]},
                 {"sourceId": ids["p2"], "fx": 0.8, "fy": 0.4, "motion": "drift", "lines": ["CHECK FROM THE GROUND."]}]
        plan = {"kind": "marva_story", "voiceSourceId": ids["voice"], "musicSourceId": ids["music"], "logoSourceId": ids["logo"],
                "beatPeriod": 0.5, "cuts": [2.0, 4.0, 6.0], "shots": shots, "label": "HOMEOWNER TIP"}
        refused = [dict(plan, shots=[dict(shots[0], sourceId=ids["v"]), *shots[1:]]),  # a video: photos only
                   dict(plan, shots=shots[:2], cuts=[2.0, 4.0]),  # too few photos
                   {k: v for k, v in plan.items() if k != "voiceSourceId"},  # no voice over
                   dict(plan, voiceSourceId=ids["quiet"]),  # a silent voice over
                   dict(plan, cuts=[2.0, 4.0])]  # one cut per photo
        for bad in refused:
            status, data = self.c.req("POST", "/jobs", json.dumps(bad).encode())
            self.assertEqual(status, 422, data)
        status, data = self.c.req("POST", "/jobs", json.dumps(refused[0]).encode())
        self.assertIn("photos only", json.dumps(data))
        status, data = self.c.req("POST", "/jobs", json.dumps(refused[3]).encode())
        self.assertIn("never made without a voice over", json.dumps(data))
        status, data = self.c.req("POST", "/jobs", json.dumps(plan).encode())
        self.assertEqual(status, 202, data)
        while self.r.run_one():
            pass
        status, job = self.c.req("GET", f"/jobs/{data['jobId']}")
        self.assertEqual(job["status"], "done", job)
        out = self.r.render_path(data["jobId"])
        info = R.probe(out)
        self.assertEqual((info["width"], info["height"], info["hasAudio"]), (1080, 1920, True))
        self.assertAlmostEqual(info["duration"], R.STORY_VOICE_AT + 6.0 + R.STORY_END_SECONDS - 0.6 + R.STORY_TAIL, delta=0.3)
        self.assertLessEqual(info["duration"], 60)  # Meta's story limit
        self.assertIsNone(R.voice_check(out, info["duration"]))  # the voice is heard in the finished story

    def test_bad_upload_is_refused(self):
        bad = self.tmp / "bad.mp4"
        bad.write_bytes(b"not a video")
        status, data = self.c.upload(bad)
        self.assertEqual(status, 422, data)


if __name__ == "__main__":
    unittest.main()


class InspectTest(unittest.TestCase):
    """Measures that decide whether a file is raw camera footage of usable quality (Dec 6, 2026)."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        run = lambda *a: subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *a], check=True)  # noqa: E731
        font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        # A panning shot with a fixed logo in the corner, two hard cuts and a loud steady soundtrack.
        cls.edited = cls.tmp / "edited.mp4"
        run("-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30,crop=1080:1920", "-f", "lavfi", "-i",
            "smptebars=size=1080x1920:rate=30", "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*220*t)*(1+0.5*sin(2*PI*2*t)):s=48000",
            "-filter_complex",
            "[0:v]trim=0:2,setpts=PTS-STARTPTS[a];[1:v]trim=0:2,setpts=PTS-STARTPTS[b];[0:v]trim=2:4,setpts=PTS-STARTPTS[c];"
            f"[a][b][c]concat=n=3:v=1:a=0,drawtext=fontfile={font}:text='@watermark':fontsize=90:fontcolor=white:borderw=6:x=40:y=h-200[v]",
            "-map", "[v]", "-map", "2:a", "-t", "6", "-c:v", "libx264", "-c:a", "aac", str(cls.edited))
        # Small, low frame rate, silent.
        cls.small = cls.tmp / "small.mp4"
        run("-f", "lavfi", "-i", "testsrc=size=640x360:rate=15", "-t", "4", "-c:v", "libx264", str(cls.small))

    def test_edited_clip(self):
        info = R.probe(self.edited)
        rep = R.inspect_media(self.edited, info)
        self.assertTrue(rep["measured"])
        self.assertEqual((rep["width"], rep["height"]), (1080, 1920))
        self.assertGreaterEqual(rep["cuts"], 2)
        self.assertFalse(rep["cameraTags"])
        self.assertGreater(rep["audio"]["loudness"], -16)
        self.assertIsNotNone(rep["overlay"])
        x0, y0, x1, y1 = rep["overlay"]
        self.assertGreater(y1, 0.8)  # the logo sits at the bottom
        with tempfile.TemporaryDirectory() as td:
            self.assertTrue(R.overlay_crop(self.edited, info, rep["overlay"], Path(td)))

    def test_small_silent_clip(self):
        rep = R.inspect_media(self.small, R.probe(self.small))
        self.assertEqual((rep["width"], rep["height"]), (640, 360))
        self.assertLess(rep["fps"], 16)
        self.assertEqual(rep["cuts"], 0)
        self.assertNotIn("audio", rep)
