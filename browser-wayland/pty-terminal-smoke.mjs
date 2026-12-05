import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { measureShellReply, typeShellCommand } from "./terminal-input.mjs";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
url.searchParams.set("runtime", "unkernel");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 920 } });
  const requests = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  const wasmPath = new URL("ghostty-vt.wasm", url).pathname;
  page.setDefaultTimeout(10000);
  await page.goto(url.href);
  assert.ok(!requests.some(path => path === wasmPath || path.endsWith("/console.cpio.gz") || path.includes("/terminal-renderer/")));

  async function open() {
    await page.locator('[data-launch="linux"]').click();
    const surface = page.locator("iframe.linux-surface");
    const frame = await (await surface.elementHandle()).contentFrame();
    await frame.waitForURL(value => value.searchParams.get("app") === "pty");
    const status = frame.locator("#status[data-shell], #status[data-error]");
    await status.waitFor();
    assert.equal(await status.getAttribute("data-error"), null, await status.textContent());
    assert.equal(await status.getAttribute("data-cpus"), url.searchParams.get("cpus") ?? "4");
    await page.waitForFunction(() => window.lastFrame && !window.lastFrame.animating);
    await frame.locator("#desktop canvas").click();
    return frame;
  }

  const frame = await open();
  const workers = page.workers();
  assert.ok(workers.length, "The terminal should run in a guest Worker");
  assert.ok(requests.some(path => path.endsWith("/console.cpio.gz")));
  assert.deepEqual(requests.filter(path => path.endsWith("/ghostty-vt.wasm")), [wasmPath]);
  assert.ok(!requests.some(path => path.endsWith("/foot.cpio.gz") || path.includes("/node_modules/wland/")));
  await measureShellReply(page, frame, "Linux probe", "printf '\\033]2;%s\\007' \"$(uname -s) probe\"");

  async function readRows(marker) {
    await typeShellCommand(page, `printf '\\033]2;${marker} %s\\007' "$(stty size)"`);
    await page.keyboard.press("Enter");
    await frame.waitForFunction(prefix => document.title.startsWith(prefix + " "), marker);
    const rows = Number((await frame.title()).split(" ")[1]);
    assert.ok(rows > 0);
    return rows;
  }

  // Wait for the host canvas to resize before asking the guest for its PTY size.
  const canvas = frame.locator("#desktop canvas");
  const originalRows = await readRows("Before");
  const oldHeight = await canvas.evaluate(node => node.height);
  await page.setViewportSize({ width: 1450, height: 520 });
  await frame.waitForFunction(height => document.querySelector("#desktop canvas").height < height, oldHeight);
  await canvas.click();
  const resizedRows = await readRows("After");
  assert.ok(resizedRows < originalRows, `Expected fewer rows after resizing, got ${originalRows} → ${resizedRows}`);

  const menu = frame.locator("#machine");
  await typeShellCommand(page, `cd /tmp; export MARK=live; printf '\\033]2;before-%s\\007' "$$"`);
  await page.keyboard.press("Enter");
  await frame.waitForFunction(() => document.title.startsWith("before-"));
  const pid = (await frame.title()).slice("before-".length);
  const terminal = await canvas.elementHandle();
  await menu.locator("summary").click();
  await menu.locator("#suspend").click();
  await frame.locator("#status[data-phase=suspended]").waitFor();
  await menu.locator("#resume").click();
  const resumed = frame.locator("#status[data-phase=running][data-shell], #status[data-error]");
  await resumed.waitFor();
  assert.equal(await resumed.getAttribute("data-error"), null, await resumed.textContent());
  assert.ok(await terminal.evaluate(node => node.isConnected), "Resume should retain the existing terminal and its scrollback");
  await menu.locator("summary").click();
  await canvas.click();
  await measureShellReply(page, frame, `after-${pid}-live-/tmp`,
    `madobe-ui windows | grep -q Control && printf '\\033]2;after-%s-%s-%s\\007' "$$" "$MARK" "$PWD"`);

  const stopped = page.workers().map(worker => worker.waitForEvent("close", { timeout: 5000 }));
  await Promise.all([...stopped, page.locator('[data-close-win="linux"]').click()]);
  await page.locator("iframe.linux-surface").waitFor({ state: "detached" });
  const reopened = await open();
  const state = await reopened.locator("#status").getAttribute("data-kernel-cache");
  assert.equal(state, "hit");
  assert.equal(await reopened.title(), "Linux shell");
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
  await typeShellCommand(page, "exit");
  await page.keyboard.press("Enter");
  await reopened.locator("#status[data-phase=off]").waitFor();
  await page.locator('[data-close-win="linux"]').click();
  const apps = page.locator("#center-apps");
  if (await apps.count() && !await apps.evaluate(node => node.open)) {
    await page.locator('[data-center="apps"]').click();
  }
  await page.locator('#installed [data-launch="terminal"]').click();
  await page.waitForFunction(() => window.shell.tree("terminal")?.get("screen")?.value?.includes("libghostty-vt"));
  assert.deepEqual([...new Set(requests.filter(path => path.endsWith("/ghostty-vt.wasm")))], [wasmPath]);
  console.log(JSON.stringify({ originalRows, resizedRows, restoredPid: pid, kernelCache: state, wasmPath }));
} finally {
  await browser.close();
}
