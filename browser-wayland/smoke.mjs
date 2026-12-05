import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const url = new URL(process.argv[2] || "http://127.0.0.1:4173/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const responses = [];
  const errors = [];
  context.on("response", response => {
    if (!response.request().serviceWorker()) responses.push(response);
  });
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", ws => errors.push("WebSocket: " + ws.url()));
  await page.goto(url.href);
  const status = page.locator("#status");
  await page.locator("#status[data-ready], #status[data-error]").waitFor({ timeout: 30000 });
  assert.equal(await status.getAttribute("data-error"), null, await status.textContent());
  const surface = page.locator("#desktop canvas").first();
  await surface.waitFor();
  const frame = await surface.evaluate(canvas => {
    const { width, height } = canvas;
    const data = canvas.getContext("2d").getImageData(0, 0, width, height).data;
    const colors = new Set(new Uint32Array(data.buffer));
    return { width, height, colors: colors.size };
  });
  assert.equal(frame.width, 640);
  assert.equal(frame.height, 480);
  assert.ok(frame.colors >= 2, "Guest surface must contain a painted pattern");

  await context.setOffline(true);
  await surface.click();
  await page.keyboard.press("a");
  await page.waitForFunction(() => /utf8: 'a'/.test(document.querySelector("#log").textContent));
  const log = await page.locator("#log").textContent();
  assert.match(log, /Linux [\w.+-]+ aarch64/);
  if (url.searchParams.get("buffers") === "kwshm") {
    assert.match(log, /buffers: kwshm/);
    assert.ok(Number(await status.getAttribute("data-buffer-bytes"))>4096);
  } else if (url.searchParams.get("buffers")==="copy") assert.match(log,/buffers: copy/);
  else assert.match(log, /profile: session/);
  const outer = log.match(/guest pidns=(\S+) mntns=(\S+)/);
  const inner = log.match(/container pid=1 host=wayland-demo pidns=(\S+) mntns=(\S+)/);
  assert.ok(inner && outer, "Missing container namespace IDs");
  assert.notEqual(inner[1], outer[1]);
  assert.notEqual(inner[2], outer[2]);
  assert.match(log, /button: 272 \(left\), state: 1 \(pressed\)/);
  assert.match(log, /button: 272 \(left\), state: 0 \(released\)/);
  assert.match(log, /wl_keyboard\] key: [^\n]+state: 1 \(pressed\)/);
  assert.equal(await status.getAttribute("data-error"), null, await status.textContent());
  assert.deepEqual(errors, []);

  // Time actual DOM keydown to the update carrying wev's decoded character.
  // Distinct letters keep previous output from satisfying the next sample.
  const inputMs = [];
  for (const key of "bcdefghijk") {
    await page.evaluate(key => {
      const log = document.querySelector("#log");
      window.keySample = new Promise(resolve => {
        document.addEventListener("keydown", () => {
          const start = performance.now();
          const observer = new MutationObserver(() => {
            if (log.textContent.includes("utf8: '" + key + "'")) {
              observer.disconnect();
              resolve(performance.now() - start);
            }
          });
          observer.observe(log, { childList: true });
        }, { capture: true, once: true });
      });
    }, key);
    await page.keyboard.press(key);
    await page.waitForFunction(key => document.querySelector("#log").textContent.includes("utf8: '" + key + "'"), key);
    inputMs.push(await page.evaluate(() => window.keySample));
  }
  inputMs.sort((a, b) => a - b);

  // Include module imports and Worker fetches. Synthetic isolation responses
  // can omit Content-Length even when the request and guest boot succeed.
  const files = [];
  // Pages reloads once to install isolation. Requests canceled during that
  // navigation may never receive a response. Count completed responses only.
  for (const response of responses) {
    if (!/^https?:/.test(response.url())) continue;
    const asset = new URL(response.url());
    assert.equal(asset.origin, url.origin);
    assert.equal(response?.status(), 200, asset.pathname);
    const length = response.headers()["content-length"];
    let bytes = length === null ? null : Number(length);
    if (bytes === null && !(await response.headerValue("content-encoding"))) {
      // Unencoded bodies have the same byte count as their HTTP payload.
      try { bytes = (await response.body()).length; } catch { /* A navigation may have discarded the body. */ }
    }
    files.push({path:asset.pathname,bytes});
  }
  const cpu = url.searchParams.get("cpu") ?? (url.searchParams.get("cpujit") === "1" ? "hybrid" : "kwemu");
  const kernelFile = Number(await status.getAttribute("data-cpus")) > 1 ? "guest-kernel-smp.wasm.gz"
    : {kwemu:"guest-kernel.wasm.gz", hybrid:"guest-kernel-cpu.wasm.gz", odin:"guest-kernel-odin.wasm.gz"}[cpu];
  for (const asset of [kernelFile, "wland.wasm", "guest.cpio.gz"]) {
    assert.ok(files.some(f => f.path.endsWith("/" + asset)), asset);
  }
  assert.ok(!files.some(f => f.path.endsWith("/foot.cpio.gz")), "wev should load only its own boot image");
  console.log(JSON.stringify({
    browser: browser.version(), guest: log.split("\n")[0], frame,
    guestMemoryMiB: Number(await status.getAttribute("data-memory-mi-b")),
    inputMedianMs: Math.round((inputMs[4] + inputMs[5]) / 2),
    firstCommitMs: Number(await status.getAttribute("data-first-frame-ms")),
    httpBodyBytes: files.every(file => file.bytes !== null) ? files.reduce((total,file) => total + file.bytes,0) : null,
    unknownBodyLengths: files.filter(file=>file.bytes===null).map(file=>file.path),
    httpRequests: files.length, offlineInput: "left click + a through k"
  }, null, 2));
} finally {
  await browser.close();
}
