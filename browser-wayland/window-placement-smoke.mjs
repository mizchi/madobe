import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 920 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
  await page.locator('[data-launch="linux"]').click();
  const guest = page.frameLocator("iframe.linux-surface");
  await guest.locator("#status[data-shell]").waitFor();
  const windowRect = app => page.evaluate(app => window.lastFrame.windows.find(w => w.app === app).tile, app);
  const settle = () => page.waitForFunction(() => !window.lastFrame.animating);
  const canvas = await page.locator("#screen").boundingBox();
  const amongWindows = (point, tag) => page.evaluate(({ point, tag }) => document.elementFromPoint(point.x, point.y)?.tagName === tag, { point, tag });
  const drag = async (x, y, dx, dy, cancel = false) => {
    x += canvas.x;
    y += canvas.y;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    await settle();
  };
  const run = async (command, title) => {
    await guest.locator("#desktop").click();
    await typeShellCommand(page, command);
    await page.keyboard.press("Enter");
    await page.waitForFunction(title => document.querySelector("iframe")?.contentDocument.title.startsWith(title), title);
    return guest.locator("title").textContent();
  };
  await settle();
  const start = await windowRect("linux");
  const notes = await windowRect("notes");
  const before = await run('printf "\\033]2;before-%s:%s\\007" "$$" "$(stty size)"', "before-");
  await drag(notes.x + 20, notes.y + 15, 75, -100, true);
  assert.equal(await page.evaluate(() => window.shell.getLayout().placements), undefined, "Escape must discard the drag");
  await page.waitForFunction(notes => {
    const rect = window.lastFrame.windows.find(w => w.app === "notes").tile;
    return rect.x === notes.x && rect.y === notes.y;
  }, notes);
  await drag(notes.x + 20, notes.y + 15, start.x - notes.x + 80, start.y - notes.y + 65);
  assert.deepEqual(await windowRect("linux"), start, "moving Notes must preserve the guest rectangle");
  const overlap = await windowRect("notes");
  assert.notDeepEqual(overlap, notes);
  const point = { x: canvas.x + Math.max(start.x, overlap.x) + 12, y: canvas.y + Math.max(start.y + 30, overlap.y) + 12 };
  assert.ok(await amongWindows(point, "CANVAS"), "Notes must receive pointer events above the guest iframe");
  await page.locator('[data-show-win="linux"]').click();
  await page.waitForFunction(({x, y}) => document.elementFromPoint(x, y)?.tagName === "IFRAME", point);

  const corner = { x: start.x + start.w - 2, y: start.y + start.h - 2 };
  await page.mouse.move(canvas.x + corner.x, canvas.y + corner.y);
  await page.waitForFunction(() => document.querySelector("#screen").style.cursor === "nwse-resize");
  await drag(corner.x, corner.y, -92, -78);
  const resized = await windowRect("linux");
  assert.equal(Math.round(resized.w), Math.round(start.w - 92));
  assert.equal(Math.round(resized.h), Math.round(start.h - 78));
  assert.deepEqual(await windowRect("notes"), overlap);
  const after = await run('printf "\\033]2;after-%s:%s\\007" "$$" "$(stty size)"', "after-");
  assert.equal(after.split(":")[0].slice(6), before.split(":")[0].slice(7), "resizing must keep the same PTY process");
  assert.notEqual(after.split(":")[1], before.split(":")[1], "the guest PTY grid must follow the new size");

  await page.locator('[data-min-win="linux"]').click();
  await page.locator("iframe.linux-surface").waitFor({ state: "hidden" });
  await page.locator('[data-show-win="linux"]').click();
  await page.locator("iframe.linux-surface").waitFor();
  await settle();
  assert.deepEqual(await windowRect("linux"), resized, "restore must reuse the moved rectangle");

  await page.reload();
  await guest.locator("#status[data-shell]").waitFor();
  await settle();
  assert.deepEqual(await windowRect("linux"), resized, "manual positions must survive reload");
  const grab = { x: resized.x + 20, y: resized.y + 15 };
  await drag(grab.x, grab.y, 120, -grab.y + 2, true);
  assert.equal(await page.evaluate(() => window.shell.zoomed), null);
  await page.waitForFunction(rect => window.lastFrame.windows.find(w => w.app === "linux").tile.y === rect.y, resized);

  const maximize = async () => {
    await drag(grab.x, grab.y, 120, -grab.y + 2);
    await page.waitForFunction(() => window.shell.zoomed === "linux" && !window.lastFrame.animating &&
      window.lastFrame.windows.find(w => w.app === "linux").tile.w > 600);
    return windowRect("linux");
  };
  const maximizeRect = await maximize();
  await page.locator('[data-zoom-win="linux"]').click();
  await page.waitForFunction(w => !window.shell.zoomed && window.lastFrame.windows.find(a => a.app === "linux").tile.w === w, resized.w);
  assert.deepEqual(await windowRect("linux"), resized, "unmaximizing must recover the pre-snap rectangle");

  const zoomed = await maximize();
  const center = zoomed.x + zoomed.w / 2;
  await drag(center, zoomed.y + 15, -45, 195, true);
  assert.equal(await page.evaluate(() => window.shell.zoomed), "linux");
  await page.waitForFunction(w => window.lastFrame.windows.find(a => a.app === "linux").tile.w === w, zoomed.w);
  await drag(center, zoomed.y + 15, -45, 195);
  await page.waitForFunction(w => !window.shell.zoomed && window.lastFrame.windows.find(a => a.app === "linux").tile.w === w, resized.w);
  const restored = await windowRect("linux");
  assert.equal(restored.h, resized.h);
  assert.equal(Math.round(restored.x + restored.w / 2), Math.round(center - 45), "grab point must stay under the pointer");
  assert.ok(restored.y > maximizeRect.y + 150);
  await page.locator("#arrange-windows").click();
  await page.waitForFunction(overlap => {
    const rect = window.lastFrame.windows.find(w => w.app === "notes").tile;
    return !window.shell.getLayout().placements && !window.lastFrame.animating
      && (rect.x !== overlap.x || rect.y !== overlap.y);
  }, overlap);
  assert.deepEqual(errors, []);
  console.log({ before, after, resize: [resized.w, resized.h], restoredPlacement: true, topSnap: true });
} finally {
  await browser.close();
}
