import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
if (!url.searchParams.has("memory")) url.searchParams.set("memory", "256");
const direct = url.searchParams.get("terminal") === "pty";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 940 } });
  const assets = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/tools/")) assets.push(path.split("/").at(-1));
  });
  await page.goto(url.href);
  await page.locator(direct ? '[data-launch="linux"]' : '[data-launch="wayland"]').click();
  const frame = direct && await (await page.locator("iframe.linux-surface").elementHandle()).contentFrame();
  if (direct) await frame.locator("#status[data-shell]").waitFor();
  const terminal = direct ? frame.locator("#desktop canvas") :
    page.frameLocator(".wayland-session").locator('[data-wayland-tile="wayland"] canvas[tabindex]').first();
  await terminal.waitFor();
  assert.deepEqual(assets, []);
  let seq = 0;
  async function run(command) {
    const marker = "guest-tool-" + ++seq + "-";
    await terminal.click({ position: { x: 25, y: 35 } });
    await typeShellCommand(page, `${command}; printf "\\033]2;${marker}%s\\007" "$?"`);
    await page.keyboard.press("Enter");
    const title = page.locator('[data-show-win="wayland"]').filter({ hasText: marker });
    try {
      if (direct) {
        await frame.waitForFunction(prefix => document.title.startsWith(prefix), marker, { timeout: 135000 });
        assert.equal(await frame.title(), marker + "0", command);
      } else {
        await title.waitFor({ state: "attached", timeout: 135000 });
        assert.equal(await title.textContent(), marker + "0", command);
      }
    } catch (error) {
      await page.screenshot({ path: "/tmp/madobe-guest-tool-error.png" });
      throw error;
    }
  }
  await run("node -p '6 * 7' | grep -q 42");
  assert.deepEqual(assets, ["node.tar.gz"]);
  await run("node -v | grep -q v24.22.2");
  await run("moonc -v | grep -q 0.10.19");
  assert.deepEqual(assets, ["node.tar.gz", "moonbit.tar.gz"]);
  await run("printf 'pub fn answer() -> Int { 6 * 7 }\\n' > /tmp/answer.mbt");
  await run("moonc compile -target js -exported_functions answer -o /tmp/answer.mjs /tmp/answer.mbt");
  await run("node -e 'import(\"/tmp/answer.mjs\").then(m => console.log(m.answer()))' | grep -q 42");
  await page.locator('[data-center="settings"]').click();
  await page.locator("#guest-ui-access").check();
  await run("node -e 'console.log(JSON.parse(require(\"node:child_process\").execFileSync(\"madobe-ui\",[\"windows\"])).result.windows[0].id)' | grep -q todo");
  assert.deepEqual(assets, ["node.tar.gz", "moonbit.tar.gz"]);
  console.log("ok   lazily loaded ARM64 Node.js and MoonBit's Wasm compiler produced working JavaScript");
} finally {
  await browser.close();
}
