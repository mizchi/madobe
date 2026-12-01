// Observe buffers submitted to the real Web Audio graph after clicking the tile.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
url.searchParams.set("sound", "1");
url.searchParams.set("handoff", "1");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 920 } });
  await page.addInitScript(() => {
    const original = AudioBufferSourceNode.prototype.start;
    window.playedPCM = [];
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.buffer) {
        const b = this.buffer;
        window.playedPCM.push({
          rate: b.sampleRate,
          channels: b.numberOfChannels,
          frames: b.length,
          left: Array.from(b.getChannelData(0).subarray(0, 4)),
          right: Array.from(b.getChannelData(1).subarray(0, 4)),
        });
      }
      return original.apply(this, args);
    };
  });
  await page.goto(url.href);
  await page.waitForFunction(() => crossOriginIsolated);
  await page.locator('[data-launch="linux"]').click();
  const guest = page.frameLocator("iframe.linux-surface"),
    output = guest.locator("#sound-status");
  const results = [];
  for (const provider of ["odin", "unkernel", "odin"]) {
    await guest.locator('#status[data-runtime="' + provider + '"][data-shell]').waitFor();
    const frame = page.frames().find((f) => f.parentFrame() && f.url().includes("sound=1"));
    await frame.evaluate(() => (window.playedPCM.length = 0));
    await guest.locator("#play-tone").click();
    await frame.waitForFunction(
      () => !document.querySelector("#play-tone").disabled && window.playedPCM.length > 0,
    );
    assert.ok(Number(await output.getAttribute("data-frames")) >= 4096, await output.textContent());
    const chunks = await frame.evaluate(() => window.playedPCM);
    assert.ok(chunks.every((c) => c.rate === 16000 && c.channels === 2));
    assert.equal(chunks[0].left[0], 5120 / 32768);
    assert.equal(chunks[0].right[0], -5120 / 32768);
    const frames = chunks.reduce((n, c) => n + c.frames, 0);
    assert.ok(frames >= 4096);
    results.push({ provider, frames });
    if (results.length < 3) await guest.locator("#handoff").click();
  }
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
}
