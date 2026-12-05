import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { observeLinuxLaunch, readLaunchTime } from "./launch-time.mjs";
import { measureLongOutput, typeShellCommand } from "./terminal-input.mjs";

const url = new URL(process.argv[2] || "http://127.0.0.1:4173/desktop/");
url.searchParams.set("terminal", "foot");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: url.searchParams.get("backend") === "odin-gpu" ? ["--enable-unsafe-webgpu", "--use-angle=swiftshader"] : [],
});
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 920 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  if (process.env.VERBOSE) page.on("console", m => console.log(m.text()));
  const errors = [];
  const archives = [];
  const guestResponses = [];
  const strict = url.searchParams.get("cpu") === "odin";
  const hybrid = url.searchParams.get("cpu") === "hybrid" || url.searchParams.get("cpujit") === "1";
  const kwshm = url.searchParams.get("buffers") === "kwshm";
  const runtime = url.searchParams.get("runtime") ?? (strict || hybrid || kwshm ? "odin" : "unkernel");
  const defaultCpus = runtime === "unkernel" && !strict && !hybrid && url.searchParams.get("handoff") !== "1" ? 4 : 1;
  const cpus = Number(url.searchParams.get("cpus") ?? defaultCpus);
  const kernelName = cpus > 1 ? "guest-kernel-smp.wasm.gz" : strict ? "guest-kernel-odin.wasm.gz" : hybrid ? "guest-kernel-cpu.wasm.gz" : "guest-kernel.wasm.gz";
  const runtimePaths = new Set();
  const agent = url.searchParams.get("agent") ?? (runtime === "odin" ? "odin" : "kwbox");
  const checkpoint = url.searchParams.get("boot") === "checkpoint" && !url.searchParams.has("disk");
  const guestPath = new URL("linux/", url).pathname;
  page.on("pageerror", error => errors.push(String(error)));
  context.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.includes("/node_modules/unkernel/") || /\/odin-runtime\/host(?:-cpu)?\.wasm$/.test(path) || path.endsWith("/odin-guest/agent.cpio.gz")) runtimePaths.add(path);
    const name = path.split("/").at(-1);
    if (/^(?:unkernel\.wasm|guest-kernel(?:-cpu|-odin|-smp)?\.wasm\.gz|(?:guest|foot)\.(?:cpio|tar)\.gz)$/.test(name)) archives.push(name);
  });
  context.on("response", response => {
    const req = response.request();
    if (req.method() === "GET" && !req.serviceWorker() && new URL(req.url()).pathname.startsWith(guestPath)) {
      guestResponses.push(response);
    }
  });
  await observeLinuxLaunch(page);
  await page.goto(url.href);
  await page.waitForFunction(() => crossOriginIsolated);
  const launch = page.locator('[data-launch="linux"]');
  await launch.waitFor();
  assert.equal(await page.evaluate(() => crossOriginIsolated), true, "Linux requires cross-origin isolation");
  if (url.searchParams.get("backend") === "odin-gpu") {
    await page.waitForFunction(() => window.gpuInstances?.() > 0);
  }
  assert.equal(archives.length, 0, "Linux must be loaded on demand");
  const iframe = page.locator("iframe.linux-surface");
  const linux = page.frameLocator("iframe.linux-surface");
  const waitShell = async () => {
    await linux.locator("#status[data-shell], #status[data-error]").waitFor();
    assert.equal(await linux.locator("#status").getAttribute("data-error"), null, await linux.locator("#log").textContent());
  };
  async function typeCommand(cmd) {
    // The command goes through the real Wayland terminal's keyboard and PTY.
    await linux.locator("#desktop").click();
    await typeShellCommand(page, cmd);
  }
  async function command(cmd) {
    await typeCommand(cmd);
    await page.keyboard.press("Enter");
  }
  const guestTitle = () => linux.locator("title").textContent();
  async function waitTitle(prefix) {
    await page.waitForFunction(p => document.querySelector("iframe")?.contentDocument?.title.startsWith(p), prefix);
    return guestTitle();
  }
  const notes = page.locator('#a11y-notes-input');
  async function typeNote(s) {
    const box = await notes.boundingBox();
    assert.ok(box);
    await page.mouse.click(box.x + 6, box.y + box.height / 2);
    await page.keyboard.type(s);
  }
  await launch.click();
  await iframe.waitFor();
  await waitShell();
  await command('printf "\\033]2;affinity:%s\\007" "$(awk \'/Cpus_allowed_list/ {print $2}\' /proc/self/status)"');
  assert.equal(await waitTitle("affinity:"), cpus > 1 ? `affinity:0-${cpus - 1}` : "affinity:0");
  assert.deepEqual([...new Set(archives)].sort(), ["foot.cpio.gz", kernelName]);
  assert.equal(await linux.locator("#status").getAttribute("data-runtime"), runtime);
  assert.equal(await linux.locator("#status").getAttribute("data-agent"), agent);
  assert.equal([...runtimePaths].some(path => path.endsWith("/odin-guest/agent.cpio.gz")), agent === "odin");
  const sdkLoaded = [...runtimePaths].some(path => path.includes("/node_modules/unkernel/"));
  const odinLoaded = [...runtimePaths].some(path => /\/odin-runtime\/host(?:-cpu)?\.wasm$/.test(path));
  assert.equal(sdkLoaded, runtime === "unkernel", "The launch must use the selected host SDK");
  assert.equal(odinLoaded, runtime === "odin", "The independent host must load its Odin Wasm module");
  let sharedBufferBytes;
  if (kwshm) {
    await linux.locator("#status[data-buffer-bytes]").waitFor();
    sharedBufferBytes = Number(await linux.locator("#status").getAttribute("data-buffer-bytes"));
    assert.ok(sharedBufferBytes > 4096, "Wayland must read the exported pixels from guest memory");
  }
  if ((hybrid || strict) && runtime === "odin") {
    await linux.locator("#status[data-cpu-instructions]").waitFor();
    assert.ok(Number(await linux.locator("#status").getAttribute("data-cpu-instructions"))>0);
    if(strict) assert.equal(await linux.locator("#status").getAttribute("data-cpu-reference"),"0");
  }
  const kernelRequests = () => archives.filter(name => name === kernelName).length;
  const firstKernelRequests = kernelRequests();
  const rootfsRequests = () => archives.filter(name => name === "foot.cpio.gz").length;
  const initialRootfsRequests = rootfsRequests();
  if (checkpoint) assert.equal(await linux.locator("#status").getAttribute("data-checkpoint"), "stored", await linux.locator("#log").textContent());
  assert.equal(await linux.locator("#status").getAttribute("data-kernel-cache"), "miss");
  const frame = page.frames().find(f => f.parentFrame() && f.url().includes("app=foot"));
  assert.ok(frame);
  const kernelWorkers = page.workers();
  assert.ok(kernelWorkers.length, "Expected guest Worker");
  const readyMs = await frame.evaluate(() => performance.getEntriesByName("linux.shell")[0].duration);
  const launchToShellMs = await readLaunchTime(page);
  let linuxHttpBodyBytes = 0;
  for (const response of guestResponses) {
    assert.ok(response.ok(), response.url());
    const length = response.headers()["content-length"];
    if (!length) linuxHttpBodyBytes = null;
    else if (linuxHttpBodyBytes !== null) linuxHttpBodyBytes += Number(length);
  }
  const grid = 'printf "\\033]2;%s:%s\\007" "$(uname -s)" "$(stty size)"';
  await context.setOffline(true);
  await command("echo alive > /tmp/probe; " + grid);
  const first = await waitTitle("Linux:");
  if (url.searchParams.has("disk")) {
    await command('echo persisted > /data/madobe-e2e && sync && printf "\\033]2;volume-written\\007"');
    await waitTitle("volume-written");
  }
  assert.match(first, /^Linux:\d+ \d+$/);
  await typeCommand('printf "\\033]2;typed-%s\\007" ');
  await page.keyboard.press("Control+Shift+KeyU");
  await page.keyboard.type("e9");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.equal(await waitTitle("typed-"), "typed-é");

  const largeOutput = await measureLongOutput(page, frame);
  await typeNote("notes-only");
  assert.equal(await page.evaluate(() => window.shell.tree("notes").get("input").value), "notes-only");
  await page.setViewportSize({ width: 1800, height: 1040 });
  await page.waitForFunction(() => !window.lastFrame.animating);
  await command('printf "\\033]2;resized:%s:%s\\007" "$(cat /tmp/probe)" "$(stty size)"');
  const resized = await waitTitle("resized:alive:");
  assert.notEqual(resized.split(":").at(-1), first.split(":")[1], "PTY grid must follow the tile size");
  assert.equal(await page.evaluate(() => window.shell.tree("notes").get("input").value), "notes-only");

  await page.keyboard.press("Alt+Digit2");
  await iframe.waitFor({ state: "hidden" });
  await page.locator("#ws1").click();
  await iframe.waitFor({ state: "visible" });
  assert.equal(await guestTitle(), resized);
  // Frame removal and Worker.close arrive as separate browser protocol events.
  const stopped = Promise.all(kernelWorkers.filter(w => page.workers().includes(w)).map(w => w.waitForEvent("close", { timeout: 5000 })));
  await Promise.all([stopped, page.locator('[data-close-win="linux"]').click()]);
  await iframe.waitFor({ state: "detached" });
  assert.equal(page.frames().includes(frame), false);
  assert.ok(kernelWorkers.every(w => !page.workers().includes(w)), "Guest Workers survived close");

  await context.setOffline(false);
  await launch.click();
  await waitShell();
  if (checkpoint) {
    assert.equal(await linux.locator("#status").getAttribute("data-checkpoint"),"hit");
    assert.equal(rootfsRequests(),initialRootfsRequests);
  }
  await command('test ! -e /tmp/probe && ip link show lo | grep -qi up && printf "\\033]2;fresh\\007"');
  await waitTitle("fresh");
  if (url.searchParams.has("disk")) {
    await command('cat /data/madobe-e2e | grep -qx persisted && printf "\\033]2;volume-persisted\\007"');
    await waitTitle("volume-persisted");
  }
  await command("exit");
  await linux.locator("#restart").waitFor({ state: "visible" });
  assert.equal(await linux.locator("#status").textContent(), "終了しました。");
  await page.locator('[data-close-win="linux"]').click();
  await iframe.waitFor({ state: "detached" });
  const loading = context.waitForEvent("request", { predicate: req => new URL(req.url()).pathname.endsWith(checkpoint ? "/boot-revisions.json" : "/foot.cpio.gz") });
  await launch.click();
  await loading;
  await page.locator('[data-close-win="linux"]').click();
  await iframe.waitFor({ state: "detached" });
  await launch.click();
  await waitShell();
  assert.equal(await linux.locator("#status").getAttribute("data-kernel-cache"), "hit");
  assert.equal(kernelRequests(), firstKernelRequests, "Reopening a guest reuses compiled code without a kernel request");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ runtime, agent, backend: url.searchParams.get("backend") || "canvas", shellReadyMs: Math.round(readyMs), launchToShellMs,
    linuxHttpBodyBytes, sharedBufferBytes, output2000DrawnMs: largeOutput.enterToPaint, initialGrid: first, resizedGrid: resized, offlineShell: true, notesFocus: true,
    guestReleased: true, compiledKernelReused: true, freshBoot: true, shellExited: true, reopenAfterCancel: true }));
} finally {
  await browser.close();
}
