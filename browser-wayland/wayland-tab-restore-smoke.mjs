import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
const cpus = Number(url.searchParams.get("cpus") ?? (url.searchParams.get("runtime") === "odin" ? 1 : 4));
const memory = url.searchParams.get("memory") ?? (cpus > 1 ? "128" : "96");
const disk = "wayland-tab-test";
url.searchParams.set("disk", disk);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 940 } });
  let page = await context.newPage();
  const errors = [];
  const load = async (target = url) => {
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(target.href);
    await page.waitForFunction(() => window.shell);
  };
  const terminal = id => page.frameLocator('iframe.wayland-session').locator(`[data-wayland-tile="${id}"] canvas[tabindex]`).first();
  const title = async (id, marker, command) => {
    await terminal(id).click({ position: { x: 20, y: 25 } });
    await typeShellCommand(page, command);
    await page.keyboard.press("Enter");
    const button = page.locator(`[data-show-win="${id}"]`).filter({ hasText: marker });
    await button.waitFor({ state: "attached" });
    return (await button.textContent()).slice(marker.length);
  };
  await load();
  await page.locator('[data-launch="wayland"]').click();
  await terminal("wayland").waitFor();
  assert.match(await page.frameLocator("iframe.wayland-session").locator("#status").textContent(), /\/data: wayland-tab-test/);
  await page.locator('[data-launch="wayland"]').click();
  await terminal("wayland-2").waitFor();
  const shell = 'printf "\\033]2;%s-%s-%s\\007"';
  const first = await title("wayland", "before-", `cd /tmp; echo saved > madobe-tab; echo saved >/data/madobe-tab && ${shell} before "$$" "$PWD"`);
  const second = await title("wayland-2", "before-", `${shell} before "$$" "$PWD"`);
  assert.notEqual(first, second);
  await page.evaluate(() => {
    const { IDBObjectStore, DOMException } = document.querySelector("iframe.wayland-session").contentWindow;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "sessions") {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("test storage quota", "QuotaExceededError");
      }
      return put.apply(this, args);
    };
  });
  await page.locator("#save-wayland").click();
  await page.locator("#wayland-result").filter({ hasText: "test storage quota" }).waitFor();
  assert.equal(await title("wayland", "live-", `${shell} live "$$" "$PWD"`), first);
  await page.locator('[data-zoom-win="wayland-2"]').click();
  await terminal("wayland").waitFor({ state: "hidden" });
  await page.locator("#save-wayland").click({ timeout: 2500 });
  await page.locator("#resume-wayland").waitFor({ timeout: 30000 });
  await page.close();

  const mismatched = await context.newPage();
  const otherSettings = new URL(url);
  if (url.searchParams.get("runtime") === "odin") otherSettings.searchParams.set("memory", "128");
  else otherSettings.searchParams.set("cpus", cpus === 1 ? "4" : "1");
  await mismatched.goto(otherSettings.href);
  await mismatched.locator("#wayland-notice").filter({ hasText: "起動設定が一致しません" }).waitFor();
  assert.equal(await mismatched.locator("#save-wayland").isVisible(), false);
  await mismatched.locator("#wayland-checkpoint").filter({ hasText: /wayland-tab-test.*2 窓/ }).waitFor();
  await mismatched.close();

  page = await context.newPage();
  const automatic = new URL(url);
  automatic.searchParams.delete("cpus");
  automatic.searchParams.delete("memory");
  await load(automatic);
  await terminal("wayland-2").waitFor({ timeout: 30000 });
  assert.equal(await page.frameLocator("iframe.wayland-session").locator("#status").getAttribute("data-cpus"), String(cpus));
  assert.equal(await page.frameLocator("iframe.wayland-session").locator("#status").getAttribute("data-memory-mi-b"), memory);
  assert.equal(await terminal("wayland").isVisible(), false);
  await page.locator("#arrange-windows").click();
  await terminal("wayland").waitFor({ timeout: 4500 });
  await page.waitForFunction(() => !window.lastFrame.animating);
  const windows = await page.evaluate(() => window.lastFrame.windows.map(({ tile }) => tile));
  for (const [index, a] of windows.entries()) {
    for (const b of windows.slice(index + 1)) {
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
    }
  }
  const after = await title("wayland", "after-", `test "$(cat /tmp/madobe-tab)" = saved && test "$(cat /data/madobe-tab)" = saved && ${shell} after "$$" "$PWD"`);
  assert.equal(after, first);
  assert.equal(await title("wayland-2", "after-", `${shell} after "$$" "$PWD"`), second);
  await page.locator("#save-wayland").click();
  await page.locator("#resume-wayland").waitFor();
  await page.close();
  const explicit = await context.newPage();
  await explicit.goto(otherSettings.href);
  await explicit.locator("#wayland-notice").filter({ hasText: "起動設定が一致しません" }).waitFor();
  await explicit.locator("#stop-wayland").click();
  await explicit.locator('iframe.wayland-session').waitFor({ state: 'detached' });
  await explicit.locator('[data-show-win^="wayland"]').first().waitFor({ state: "detached" });
  await explicit.locator("#fresh-wayland").click();
  await explicit.locator('[data-state="temporary"]').waitFor();
  await explicit.frameLocator("iframe.wayland-session").locator("#status[data-shell]").waitFor({ state: "attached" });
  assert.equal(await explicit.locator("#save-wayland").isVisible(), false);
  await explicit.locator("#wayland-checkpoint").filter({ hasText: /wayland-tab-test.*2 窓/ }).waitFor();
  await explicit.locator("#stop-wayland").click();
  await explicit.locator('iframe.wayland-session').waitFor({ state: 'detached' });
  await explicit.locator('[data-show-win^="wayland"]').first().waitFor({ state: "detached" });
  await explicit.locator("#resume-wayland").click();
  await explicit.frameLocator("iframe.wayland-session").locator("#status[data-restored]").waitFor({ state: "attached" });
  const restoredUrl = new URL(await explicit.locator('iframe.wayland-session').getAttribute('src'));
  assert.equal(restoredUrl.searchParams.get("memory"), memory);
  assert.equal(restoredUrl.searchParams.get("cpus"), String(cpus));
  assert.equal(await explicit.frameLocator("iframe.wayland-session").locator("#status").getAttribute("data-cpus"), String(cpus));
  assert.equal(restoredUrl.searchParams.get("disk"), disk);
  await explicit.waitForFunction(() => document.querySelectorAll('[data-show-win^="wayland"]').length === 2);
  await explicit.locator("#wayland-checkpoint").filter({ hasText: "保存済みセッションなし" }).waitFor();
  await explicit.locator("#save-wayland").click();
  await explicit.locator("#resume-wayland").waitFor();
  await explicit.close();
  const writer = await context.newPage();
  const writerURL = new URL('linux/', url);
  writerURL.searchParams.set("app", "foot");
  writerURL.searchParams.set("disk", disk);
  if (url.searchParams.has("runtime")) writerURL.searchParams.set("runtime", url.searchParams.get("runtime"));
  await writer.goto(writerURL.href);
  await writer.locator("#status[data-shell]").waitFor();
  await writer.locator("#desktop canvas[tabindex]").first().click();
  await typeShellCommand(writer, 'echo changed >/data/madobe-tab && sync && printf "\\033]2;disk-written\\007"');
  await writer.keyboard.press("Enter");
  await writer.waitForFunction(() => document.title === "disk-written");
  await writer.locator("#machine summary").click();
  await writer.locator("#poweroff").click();
  await writer.locator('#status[data-phase="off"]').waitFor();
  await writer.close();

  page = await context.newPage();
  await load();
  const notice = page.locator("#wayland-notice").filter({ hasText: "保存データは保持しています" });
  await notice.waitFor();
  assert.match(await notice.textContent(), /generation|written after the snapshot/i);
  assert.equal(await page.locator("#save-wayland").isVisible(), false);
  assert.equal(await page.evaluate(scope => new Promise((resolve, reject) => {
    const opening = indexedDB.open("madobe-wayland", 2);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const transaction = db.transaction("sessions");
      transaction.oncomplete = () => db.close();
      const get = transaction.objectStore("sessions").get(scope);
      get.onsuccess = () => resolve(get.result?.windows.length);
      get.onerror = () => reject(get.error);
    };
  }), new URL(".", url).pathname), 2);
  await page.locator("#stop-wayland").click();
  await page.locator("iframe.wayland-session").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log({ tabClosed: true, rearrangedAfterRestore: true, bothPidsPreserved: true, workingDirectoryPreserved: true, filePreserved: true, quotaRollback: true, profileMismatchPreserved: true, diskMismatchPreserved: true, temporaryBootPreserved: true, recoveredWithoutOpenWindows: true });
} finally {
  await browser.close();
}
