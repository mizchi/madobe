// Observe the actual canvas pixels before and after a DOM key event and a live
// host switch, without injecting Linux events through an internal test hook.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
url.searchParams.set("display", "fb");
url.searchParams.set("handoff", "1");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 920 } });
  await page.goto(url.href);
  await page.waitForFunction(() => crossOriginIsolated);
  await page.locator('[data-launch="linux"]').click();
  const guest = page.frameLocator("iframe.linux-surface");
  const status = guest.locator("#status");
  await guest.locator("#status[data-display],#status[data-error]").waitFor();
  assert.equal(await status.getAttribute("data-error"), null, await status.textContent());
  const frame = page.frames().find((f) => f.parentFrame() && f.url().includes("display=fb"));
  const canvas = guest.locator("#desktop canvas");
  async function expectPixel(x, y, rgba) {
    await frame.waitForFunction(
      ([x, y, rgba]) =>
        Array.from(
          document.querySelector("#desktop canvas").getContext("2d").getImageData(x, y, 1, 1).data,
        ).join() === rgba.join(),
      [x, y, rgba],
    );
  }
  await expectPixel(164, 96, [242, 182, 78, 255]);
  await canvas.focus();
  await page.keyboard.press("ArrowRight");
  await expectPixel(172, 96, [242, 182, 78, 255]);
  await page.keyboard.press("Space");
  await expectPixel(172, 96, [90, 222, 181, 255]);
  for (const [i, target] of ["unkernel", "odin"].entries()) {
    await guest.locator("#handoff").click();
    await guest.locator('#status[data-ready][data-runtime="' + target + '"]').waitFor();
    await expectPixel(172 + 8 * i, 96, [90, 222, 181, 255]);
    await canvas.focus();
    await page.keyboard.press("ArrowRight");
    await expectPixel(180 + 8 * i, 96, [90, 222, 181, 255]);
  }
  console.log(
    JSON.stringify({
      mode: [320, 192],
      providers: ["odin", "unkernel", "odin"],
      verified: "keyboard movement and exact canvas RGBA after each restore",
    }),
  );
} finally {
  await browser.close();
}
