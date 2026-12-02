import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url.href);
  const guest = page.frameLocator("iframe.linux-surface");
  const control = (app, id) => page.locator("#a11y-" + app + "-" + id);
  const press = async (app, id) => {
    const node = control(app, id);
    await node.waitFor({ state: "attached" });
    await node.dispatchEvent("click");
  };
  async function enterName(name) {
    await control("files", "name").dispatchEvent("click");
    await page.keyboard.insertText(name);
  }
  const status = (app, summary) => control(app, "status").filter({ hasText: summary }).waitFor({ state: "attached" });
  const fileEntry = title => page.locator('#a11y [data-app="files"][role=button]').filter({ hasText: title }).first();

  await page.locator('[data-launch="files"]').click();
  await guest.locator("#status[data-shell]").waitFor();
  await status("files", "件");
  await page.locator('[data-show-win="files"]').click();
  await enterName("作業");
  await press("files", "mkdir");
  await fileEntry("作業/").dispatchEvent("click");
  await control("files", "location").filter({ hasText: "/data/作業" }).waitFor({ state: "attached" });
  await control("files", "search").dispatchEvent("click");
  await page.keyboard.insertText("未作成");
  await status("files", "0 件の検索結果");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await enterName("日本語.txt");
  await press("files", "create-file");
  const body = page.getByRole("textbox", { name: "文書本文" }).and(page.locator("textarea"));
  await body.waitFor();
  await body.click();
  await page.keyboard.insertText("日本語のメモ");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("terminal-shared");
  await page.keyboard.press("Control+s");
  await status("editor", "ディスクに保存しました");
  const saveAction = await page.evaluate(() => window.shell.audit.findLast(action => action.app === "editor" && action.action === "click" && action.result === "ok"));
  assert.equal(saveAction.target, "save");
  assert.equal(await page.evaluate(() => window.agent.workspace.launch("files") === ""), false);

  await press("editor", "arrange");
  await page.waitForFunction(() => {
    const windows = window.lastFrame.windows;
    const left = windows.find(w => w.app === "linux")?.tile;
    const right = windows.find(w => w.app === "editor")?.tile;
    return left && right && Math.abs(left.y - right.y) < 1 && right.x >= left.x + left.w && !window.lastFrame.animating;
  });
  const exec = async (command, title) => {
    await guest.locator("#desktop").click();
    await typeShellCommand(page, command);
    await page.keyboard.press("Enter");
    await page.waitForFunction(prefix => document.querySelector("iframe")?.contentDocument.title.startsWith(prefix), title);
    return guest.locator("title").textContent();
  };
  const stored = await page.evaluate(async () => {
    const fs = await document.querySelector("iframe").madobeDocumentFiles();
    return fs.read("/作業/日本語.txt");
  });
  assert.equal(stored.value, "日本語のメモ\nterminal-shared");
  assert.equal(await exec('grep -q terminal-shared /data/*/*.txt; printf "\\\\033]2;file-check-%s\\\\007" "$?"', "file-check-"), "file-check-0");

  await page.goto(url.href);
  await guest.locator("#status[data-shell]").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("disk"), url.searchParams.get("disk") ?? "workspace");
  await body.waitFor();
  assert.equal(await body.inputValue(), "日本語のメモ\nterminal-shared");

  await body.fill("保存前の下書き");
  await exec('for f in /data/*/*.txt; do echo external-update >"$f"; done; printf "\\033]2;external\\007"', "external");
  await press("editor", "save");
  await status("editor", "ディスク上のファイルが変更");
  assert.equal(await body.inputValue(), "保存前の下書き");
  const external = await page.evaluate(async () => {
    const fs = await document.querySelector("iframe").madobeDocumentFiles();
    return fs.read("/作業/日本語.txt");
  });
  assert.equal(external.value, "external-update\n");
  await page.reload();
  await body.waitFor();
  await status("editor", "下書きを復元しました");
  assert.equal(await body.inputValue(), "保存前の下書き");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ cpu: url.searchParams.get("cpu") ?? "kwemu", saved: true, reopened: true, conflictPreserved: true, split: true }));
} finally {
  await browser.close();
}
