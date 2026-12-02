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
  assert.equal(await page.evaluate(() => window.shell.focusedWindow), "files");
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
  await status("editor", "ディスクに保存しました");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => {
    const windows = window.lastFrame.windows;
    const top = windows.find(w => w.app === "linux")?.tile;
    const bottom = windows.find(w => w.app === "editor")?.tile;
    return top && bottom && Math.abs(top.x - bottom.x) < 1 && bottom.y >= top.y + top.h && !window.lastFrame.animating;
  });
  assert.ok((await body.boundingBox()).height >= 80, "the narrow editor must show multiple lines");
  await page.setViewportSize({ width: 1600, height: 950 });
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

  // A true-color band isolates the three wide cells. Identical outlines would be missing-glyph boxes.
  await exec('clear; printf "\\033[48;2;17;151;103m"; head -c 9 /data/*/*.txt; printf "\\033[0m\\n\\033]2;japanese-glyphs\\007"', "japanese-glyphs");
  const frame = page.frames().find(frame => new URL(frame.url()).searchParams.get("app") === "foot");
  await frame.waitForFunction(() => {
    const canvases = [...document.querySelectorAll("#desktop canvas")];
    const canvas = canvases.reduce((a, b) => a.width * a.height >= b.width * b.height ? a : b);
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    let left = canvas.width, right = -1, top = canvas.height, bottom = -1;
    for (let y = 0, i = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++, i += 4) {
        if (data[i] !== 17 || data[i + 1] !== 151 || data[i + 2] !== 103) continue;
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
    }
    const width = (right + 1 - left) / 3;
    if (bottom <= top || width < 6 || !Number.isInteger(width)) return false;
    const shapes = Array.from({ length: 3 }, (_, cell) => {
      let mask = "";
      for (let y = top; y <= bottom; y++) {
        for (let x = left + cell * width; x < left + (cell + 1) * width; x++) {
          mask += data[(y * canvas.width + x) * 4] > 120 ? "1" : "0";
        }
      }
      return mask;
    });
    return shapes.every(shape => shape.includes("1")) && new Set(shapes).size === 3;
  });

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
  console.log(JSON.stringify({ cpu: url.searchParams.get("cpu") ?? "kwemu", saved: true, reopened: true, conflictPreserved: true, focusPreserved: true, narrowSplit: true, japaneseGlyphs: true }));
} finally {
  await browser.close();
}
