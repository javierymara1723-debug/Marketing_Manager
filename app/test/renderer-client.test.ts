import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { signHeaders } from "../src/integrations/renderer.ts";

test("the app's signature matches the renderer's Python check", () => {
  const h = signHeaders("k".repeat(40), "POST", "/jobs", '{"a":1}');
  const dir = fileURLToPath(new URL("../../renderer/", import.meta.url));
  const out = execFileSync("python3", ["-c", `
import sys, renderer as R
h = {"X-Marva-Time": sys.argv[1], "X-Marva-Nonce": sys.argv[2], "X-Marva-Signature": sys.argv[3]}
print(R.verify(b"${"k".repeat(40)}", R.NonceCache(), "POST", "/jobs", h, b'{"a":1}'))
`, h["X-Marva-Time"], h["X-Marva-Nonce"], h["X-Marva-Signature"]], { cwd: dir }).toString().trim();
  assert.equal(out, "None");
});

test("the install copy of the renderer matches renderer/", async () => {
  const { readFile } = await import("node:fs/promises");
  const a = await readFile(new URL("../setup/renderer.py", import.meta.url), "utf8");
  const b = await readFile(new URL("../../renderer/renderer.py", import.meta.url), "utf8");
  assert.equal(a, b, "copy renderer/renderer.py to app/setup/renderer.py");
});
