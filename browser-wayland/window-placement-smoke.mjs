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
  const terminal = guest.locator("#desktop canvas");
  for (const app of ["notes", "linux"]) {
    const lock = page.locator(`[data-float-win="${app}"]`);
    assert.equal(await lock.getAttribute("aria-pressed"), "true");
    await lock.click();
    await lock.and(page.locator('[aria-pressed="false"]')).waitFor();
  }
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
    await terminal.click();
    await typeShellCommand(page, command);
    await page.keyboard.press("Enter");
    await page.waitForFunction(title => document.querySelector("iframe")?.contentDocument.title.startsWith(title), title);
    return guest.locator("title").textContent();
  };
  await settle();
  const start = await windowRect("linux");
  const notes = await windowRect("notes");
  const before = await run('printf "\\033]2;before-%s:%s\\007" "$$" "$(stty size)"', "before-");
  await drag(notes.x + 28, notes.y + 15, 75, -100, true);
  assert.equal(await page.evaluate(() => window.shell.getLayout().placements), undefined, "Escape must discard the drag");
  await page.waitForFunction(notes => {
    const rect = window.lastFrame.windows.find(w => w.app === "notes").tile;
    return rect.x === notes.x && rect.y === notes.y;
  }, notes);
  await drag(notes.x + 28, notes.y + 15, start.x - notes.x + 80, start.y - notes.y + 65);
  assert.deepEqual(await windowRect("linux"), start, "moving Notes must preserve the guest rectangle");
  const overlap = await windowRect("notes");
  assert.notDeepEqual(overlap, notes);
  const point = { x: canvas.x + Math.max(start.x, overlap.x) + 12, y: canvas.y + Math.max(start.y + 30, overlap.y) + 12 };
  assert.ok(await amongWindows(point, "CANVAS"), "Notes must receive pointer events above the guest iframe");
  await page.locator('[data-show-win="linux"]').click();
  await page.waitForFunction(({x, y}) => document.elementFromPoint(x, y)?.tagName === "IFRAME", point);

  const corner = { x: start.x + start.w - 2, y: start.y + start.h - 2 };
  const oldTerminalHeight = await terminal.evaluate(node => node.height);
  await page.mouse.move(canvas.x + corner.x, canvas.y + corner.y);
  await page.waitForFunction(() => document.querySelector("#screen").style.cursor === "nwse-resize");
  await drag(corner.x, corner.y, -92, -78);
  const resized = await windowRect("linux");
  assert.equal(Math.round(resized.w), Math.round(start.w - 92));
  assert.equal(Math.round(resized.h), Math.round(start.h - 78));
  assert.deepEqual(await windowRect("notes"), overlap);
  const frame = await (await page.locator("iframe.linux-surface").elementHandle()).contentFrame();
  await frame.waitForFunction(height => document.querySelector("#desktop canvas")?.height < height, oldTerminalHeight);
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
  const grab = { x: resized.x + 28, y: resized.y + 15 };
  const toTop = [canvas.width / 2 - grab.x, 2 - grab.y];
  await drag(grab.x, grab.y, ...toTop, true);
  assert.equal(await page.evaluate(() => window.shell.zoomed), null);
  await page.waitForFunction(rect => window.lastFrame.windows.find(w => w.app === "linux").tile.y === rect.y, resized);

  const maximize = async () => {
    await drag(grab.x, grab.y, ...toTop);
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

  const slot = await windowRect("notes");
  const neighbor = await windowRect("linux");
  await drag(slot.x + 28, slot.y + 15, neighbor.x - slot.x + 80, neighbor.y - slot.y + 65);
  const floating = await windowRect("notes");
  await drag(floating.x + floating.w - 2, floating.y + floating.h - 2, -120, -100);
  const small = await windowRect("notes");
  const sample = { x: slot.x + 16, y: slot.y + 16 };
  const samplePixel = ({ x, y, background }) => {
    const screen = document.querySelector("#screen");
    const sx = Math.floor(x * screen.width / screen.clientWidth);
    const sy = Math.floor(y * screen.height / screen.clientHeight);
    const color = Array.from(screen.getContext("2d").getImageData(sx, sy, 1, 1).data).join(",");
    return background === undefined ? color : color !== background;
  };
  const background = await page.evaluate(samplePixel, sample);
  await page.mouse.move(canvas.x + small.x + 28, canvas.y + small.y + 15);
  await page.mouse.down();
  await page.mouse.move(canvas.x + slot.x + slot.w / 2, canvas.y + slot.y + slot.h / 2, { steps: 8 });
  await page.waitForFunction(samplePixel, { ...sample, background });
  assert.equal((await windowRect("notes")).w, small.w, "the window keeps its size until drop");
  await page.mouse.up();
  await page.waitForFunction(({ x, y, w, h }) => {
    const rect = window.lastFrame.windows.find(window => window.app === "notes").tile;
    return !window.lastFrame.animating && rect.x === x && rect.y === y && rect.w === w && rect.h === h;
  }, slot);
  assert.deepEqual(await windowRect("linux"), neighbor, "snapping must leave the guest rectangle in place");
  await page.reload();
  await guest.locator("#status[data-shell]").waitFor();
  await settle();
  assert.deepEqual(await windowRect("notes"), slot, "the snapped bounds must survive reload");

  await drag(slot.x + 2, slot.y + 2, 85, 72);
  const inset = await windowRect("notes");
  assert.ok(inset.x > slot.x && inset.y > slot.y, "the top-left corner can resize away from its neighbors");
  await page.mouse.move(canvas.x + inset.x + 2, canvas.y + inset.y + 2);
  await page.mouse.down();
  await page.mouse.move(canvas.x + slot.x + 7, canvas.y + slot.y + 7, { steps: 8 });
  await page.waitForFunction(({ x, y }) => {
    const rect = window.lastFrame.windows.find(w => w.app === "notes").tile;
    return rect.x === x && rect.y === y;
  }, slot);
  assert.deepEqual(await windowRect("notes"), slot, "while resizing, both edges snap with their original gaps");
  await page.mouse.up();
  await settle();
  assert.deepEqual(await windowRect("notes"), slot);
  assert.deepEqual(await windowRect("linux"), neighbor);

  assert.deepEqual(errors, []);
  console.log({ before, after, resize: [resized.w, resized.h], restoredPlacement: true, topSnap: true, vacantSlot: slot, resizeSnap: true });
} finally {
  await browser.close();
}
