import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
url.searchParams.set("disk", "desktop-integration-test");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 940 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url.href);
  const nav = section => page.locator(`[data-center="${section}"]`).click();
  const guest = page.frameLocator(".wayland-session");
  const terminal = id => guest.locator(`[data-wayland-tile="${id}"] canvas[tabindex]`).first();
  const control = (app, id) => page.locator(`#a11y [data-app="${app}"][data-node="${id}"]`);
  const action = (id) => control("files", id).dispatchEvent("click");
  const status = code => page.waitForFunction(code =>
    window.shell.getTree("files")[0]?.nodes.find(n => n.id === "status")?.operation?.code === code, code);

  await page.locator('[data-launch="wayland"]').click();
  await terminal("wayland").waitFor();
  const machine = guest.locator("#status[data-shell][data-scale='2']");
  const multiCpu = Number(url.searchParams.get("cpus") ?? (url.searchParams.get("runtime") === "odin" ? 1 : 4)) > 1;
  await machine.waitFor({ state: "attached" });
  assert.equal(await machine.getAttribute("data-memory-mi-b"), url.searchParams.get("memory") ?? (multiCpu ? "128" : "96"));
  await page.waitForFunction(() => {
    const frame = document.querySelector(".wayland-session");
    const canvas = frame.contentDocument.querySelector("[data-wayland-tile='wayland'] canvas[tabindex]");
    return canvas?.width / canvas?.getBoundingClientRect().width >= 1.8;
  });
  await nav("settings");
  await page.locator("#wayland-scale").selectOption("1.25");
  await guest.locator("#status[data-scale='1.25']").waitFor({ state: "attached" });
  await page.waitForFunction(() => {
    const viewport = document.querySelector(".wayland-session").contentDocument;
    const canvas = viewport.querySelector("[data-wayland-tile='wayland'] canvas[tabindex]");
    const ratio = canvas?.width / canvas?.getBoundingClientRect().width;
    return ratio > 1.15 && ratio < 1.45;
  });

  await nav("apps");
  await page.locator('[data-launch="files"]').click();
  await status("listed");
  await page.waitForFunction(() => !window.lastFrame.animating);
  async function drop(name, data) {
    await page.evaluate(({ name, data }) => {
      const stage = document.querySelector("#stage");
      const stageRect = stage.getBoundingClientRect();
      const { content: rect } = window.lastFrame.windows.find(w => w.app === "files");
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(data)], name));
      const options = { dataTransfer: transfer, bubbles: true, cancelable: true, clientX: stageRect.x + rect.x + rect.w / 2, clientY: stageRect.y + rect.y + rect.h / 2 };
      const over = new DragEvent("dragover", options);
      if (stage.dispatchEvent(over)) throw new Error("Files did not accept the drop");
      stage.dispatchEvent(new DragEvent("drop", options));
    }, { name, data: Array.from(data) });
  }
  await drop("binary.dat", [0, 1, 255, 42]);
  await status("imported");
  let download = page.waitForEvent("download");
  await action("export-file");
  assert.deepEqual(await readFile(await (await download).path()), Buffer.from([0, 1, 255, 42]));
  await drop("binary.dat", [99]);
  await status("already_exists");
  download = page.waitForEvent("download");
  await action("export-file");
  assert.deepEqual(await readFile(await (await download).path()), Buffer.from([0, 1, 255, 42]));

  await status("exported");
  await nav("windows");
  await page.locator('[data-show-win="files"]').click();
  const importControl = control("files", "import-files");
  await page.waitForFunction(() => !window.lastFrame.animating &&
    document.querySelector('#a11y-files-import-files')?.getAttribute('aria-disabled') !== 'true' &&
    document.querySelector('#a11y-files-import-files')?.getBoundingClientRect().width > 0);
  const importButton = await importControl.boundingBox();
  assert.ok(importButton, "Import button is visible");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.mouse.click(importButton.x + importButton.width / 2, importButton.y + importButton.height / 2),
  ]);
  await chooser.setFiles({ name: "メモ.txt", mimeType: "text/plain", buffer: Buffer.from("original\n") });
  await status("imported");
  await action("open-in-linux");
  const vi = page.locator('[data-show-win^="wayland"]').filter({ hasText: "vi · メモ.txt" });
  await vi.waitFor({ state: "attached" });
  const viId = await vi.getAttribute("data-show-win");
  await terminal(viId).click({ position: { x: 35, y: 30 } });
  await page.keyboard.press("i");
  await typeShellCommand(page, "edited ");
  await page.keyboard.press("Escape", { delay: 150 });
  await typeShellCommand(page, ":wq");
  await page.keyboard.press("Enter");
  await vi.waitFor({ state: "detached" });
  await nav("windows");
  await page.locator('[data-show-win="files"]').click();
  download = page.waitForEvent("download");
  await action("export-file");
  assert.equal((await readFile(await (await download).path())).toString(), "edited original\n");

  await terminal("wayland").click({ position: { x: 25, y: 35 } });
  await typeShellCommand(page, "sleep 321 &");
  await page.keyboard.press("Enter");
  await nav("apps");
  const monitor = page.locator("#process-monitor");
  await monitor.locator("summary").click();
  const sleeping = monitor.getByRole("row").filter({ has: page.getByRole("cell", { name: "sleep", exact: true }) });
  try { await sleeping.waitFor({ timeout: 10000 }); }
  catch (error) {
    console.log("Process monitor:", await monitor.innerText());
    throw error;
  }
  await sleeping.getByRole("cell").nth(2).filter({ hasText: /\d+\.\d%/ }).waitFor();
  assert.match(await sleeping.getByRole("cell").nth(3).textContent(), /\d+\.\d MiB/);
  await sleeping.getByRole("button").click();
  assert.match(await monitor.locator("output").textContent(), /sleep.*終了しますか/);
  await sleeping.getByRole("button").click();
  await sleeping.waitFor({ state: "detached" });
  assert.match(await monitor.locator("output").textContent(), /終了シグナル/);

  await page.evaluate(() => window.shell.dispatch({ by: "human", app: "notes", target: "input", action: "setValue", data: "下書き" }));
  const session = await page.context().newCDPSession(page);
  await nav("settings");
  await page.locator("#wayland-scale").selectOption("auto");
  await session.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 930, deviceScaleFactor: 1.5, mobile: false });
  await guest.locator("#status[data-scale='1.5']").waitFor({ state: "attached" });
  await page.locator("#locale").selectOption("en");
  await guest.locator("#status").filter({ hasText: "Wayland connected" }).waitFor({ state: "attached" });
  await nav("windows");
  await page.locator('[data-show-win="files"]').click();
  assert.equal(await control("files", "import-files").textContent(), "Import files");
  await page.waitForFunction(() => window.shell.getTree("notes")[0]?.nodes.find(n => n.id === "save")?.label === "Save");
  await page.waitForFunction(() => window.shell.getTree("todo")[0]?.nodes.find(n => n.id === "input")?.label === "New task");
  assert.equal(await page.evaluate(() => window.shell.getTree("notes")[0].nodes.find(n => n.id === "input").value), "下書き");
  assert.match(await control("files", "selected-file").textContent(), /メモ\.txt/);
  assert.deepEqual(errors, []);
  console.log("ok   binary drop and export, duplicate protection, vi editing, live DPI, guest process termination, and English labels");
} finally {
  await browser.close();
}
