import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const context = await browser.newContext({
    viewport: { width: 1600, height: 940 }, permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url.href);
  const frame = page.frameLocator("iframe.wayland-session");
  const terminal = id => frame.locator(`[data-wayland-tile="${id}"] canvas[tabindex]`).first();
  async function waitForTitle(id, title) {
    await page.locator(`[data-show-win="${id}"]`).filter({ hasText: title }).waitFor();
  }
  await page.locator('[data-launch="wayland"]').click();
  await terminal("wayland").waitFor();
  await terminal("wayland").click({ position: { x: 20, y: 25 } });
  await typeShellCommand(page, "read -r value; printf '\\033]2;%s\\007' \"$value\"");
  await page.keyboard.press("Enter");

  await page.locator('[data-launch="wayland"]').click();
  await terminal("wayland-2").waitFor();
  await terminal("wayland-2").click({ position: { x: 20, y: 25 } });
  await typeShellCommand(page, "read -r value; printf '\\033]2;%s\\007' \"$value\"");
  await page.keyboard.press("Enter");

  await page.locator('[data-show-win="wayland"]').click();
  await page.evaluate(() => navigator.clipboard.writeText("paste-to-first-窓"));
  await page.locator("#paste-wayland").click();
  await page.locator("#wayland-result").filter({ hasText: "貼り付けました" }).waitFor();
  await page.waitForTimeout(350);
  await page.keyboard.press("Enter");
  await waitForTitle("wayland", "paste-to-first-窓");
  assert.equal(await page.locator('[data-show-win="wayland-2"]').textContent(), "Wayland 端末 2");

  await typeShellCommand(page, "clear; printf 'MADOBE_CLIPBOARD\\n'");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const bounds = await terminal("wayland").boundingBox();
  await page.mouse.dblclick(bounds.x + 17, bounds.y + 8);
  await page.locator("#copy-wayland").click();
  await page.locator("#wayland-result").filter({ hasText: "コピーしました" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "MADOBE_CLIPBOARD");
  await page.locator('[data-show-win="wayland-2"]').click();
  await page.locator("#copy-wayland").click();
  await page.locator("#wayland-result").filter({ hasText: "テキストを選んでコピー" }).waitFor();
  assert.deepEqual(errors, []);
  console.log("ok   clipboard transfers Unicode text to the focused terminal and copies only its selection");
} finally {
  await browser.close();
}
