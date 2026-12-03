import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const fixture = process.env.WLAND_MENU_FIXTURE;
if (!fixture) throw new Error("Set WLAND_MENU_FIXTURE to the output of build-menu-fixture.sh");
const layer = execFileSync("python3", ["-c", `
import gzip
from pathlib import Path
import sys
from boot_image import newc
sys.stdout.buffer.write(gzip.compress(newc({"wland-fixture": Path(sys.argv[1]).read_bytes()})))
`, resolve(fixture)], { cwd: import.meta.dirname });

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  // Serve the test-only initramfs member from Playwright, independently of any
  // service worker the static build normally uses to add isolation headers.
  const context = await browser.newContext({ viewport: { width: 1600, height: 940 }, deviceScaleFactor: Number(process.env.WLAND_TEST_DPR ?? 1), serviceWorkers: "block" });
  const desktop = process.argv[2] ?? "http://127.0.0.1:4173/desktop/";
  let page;
  const errors = [];
  const openDesktop = async () => {
    page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(desktop);
  };
  await context.route("**/*", async route => {
    const request = route.request();
    const foot = new URL(request.url()).pathname.endsWith("/foot.cpio.gz");
    if (!foot && !request.isNavigationRequest()) return route.continue();
    const response = await route.fetch();
    const headers = { ...response.headers(), "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
    if (foot) {
      const body = Buffer.concat([await response.body(), layer]);
      headers["content-length"] = String(body.length);
      await route.fulfill({ response, headers, body });
    } else await route.fulfill({ response, headers });
  });
  await openDesktop();
  await page.locator('[data-launch="wayland"]').click();
  const guest = () => page.frameLocator(".wayland-session");
  const surface = id => guest().locator(`[data-wayland-tile="${id}"] canvas[tabindex]`).first();
  await surface("wayland").click({ position: { x: 20, y: 35 } });
  await typeShellCommand(page, "/wland-fixture files /tmp/menu-parent >/tmp/menu.log 2>&1 &");
  await page.keyboard.press("Enter");
  await page.locator('[data-show-win="wayland-2"]').filter({ hasText: "menu-parent" }).waitFor();
  await page.waitForFunction(() => !window.lastFrame.animating);

  const owner = await guest().locator('[data-wayland-tile="wayland-2"]').boundingBox();
  const popup = guest().locator("[data-wayland-popup]");
  async function open() {
    await page.mouse.click(owner.x + owner.width - 32, owner.y + owner.height - 34, { button: "right" });
    await popup.waitFor();
    return popup.boundingBox();
  }
  await open();
  await page.keyboard.press("Escape");
  await popup.waitFor({ state: "detached" });
  await open();
  await page.locator('[data-center="settings"]').click();
  await popup.waitFor({ state: "detached" });
  await page.locator('[data-center="windows"]').click();
  const menu = await open();
  const outsideOwner = owner.x + owner.width + 16;
  assert.ok(outsideOwner > menu.x + 6 && outsideOwner < menu.x + menu.width - 6);
  await page.mouse.click(outsideOwner, menu.y + 24);
  await page.locator('[data-show-win="wayland-3"]').filter({ hasText: "Test dialog" }).waitFor();
  await surface("wayland-3").waitFor();

  await page.locator('[data-center="apps"]').click();
  await page.locator("#save-wayland").click();
  await page.locator("#resume-wayland").waitFor();
  await page.close();
  await openDesktop();
  await surface("wayland-3").waitFor();
  await page.waitForFunction(() => window.shell.focusedWindow === "wayland-3");
  await page.locator('[data-close-win="wayland-3"]').click();
  await surface("wayland-3").waitFor({ state: "detached" });
  await page.waitForFunction(() => {
    const iframe = document.querySelector(".wayland-session");
    return window.shell.focusedWindow === "wayland-2"
      && document.activeElement === iframe && iframe.contentDocument.activeElement?.isContentEditable;
  });
  await page.keyboard.press("a");
  await page.locator('[data-show-win="wayland-2"]').filter({ hasText: "Parent got a" }).waitFor();
  assert.deepEqual(errors, []);
  console.log({ clickOutsideTile: true, escapeDismissal: true, outsideDismissal: true, dialogRestored: true, focusReturnedToParent: true });
} finally {
  await browser.close();
}
