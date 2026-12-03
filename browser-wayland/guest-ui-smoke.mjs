import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
const standalone = process.env.MADOBE_UI_TERMINAL === "linux";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 940 } });
  await page.goto(url.href);
  await page.locator(`[data-launch="${standalone ? "linux" : "wayland"}"]`).click();
  const frameSelector = standalone ? ".linux-surface" : ".wayland-session";
  const frame = page.frameLocator(frameSelector);
  const terminal = frame.locator(standalone ? "#desktop canvas[tabindex]" : '[data-wayland-tile="wayland"] canvas[tabindex]').first();
  let seq = 0;
  async function run(command) {
    const marker = "guest-ui-" + ++seq + "-";
    await terminal.click({ position: { x: 25, y: 35 } });
    await typeShellCommand(page, `${command}; printf "\\033]2;${marker}%s\\007" "$?"`);
    await page.keyboard.press("Enter");
    const title = await page.waitForFunction(({ frameSelector, marker }) => {
      const title = document.querySelector(frameSelector)?.contentDocument?.title;
      return title?.startsWith(marker) ? title : false;
    }, { frameSelector, marker });
    assert.equal(await title.jsonValue(), marker + "0", command);
  }

  await run("madobe-ui windows | grep -q Control");
  await page.locator('[data-center="settings"]').click();
  const access = page.locator("#guest-ui-access");
  await access.check();
  await run("madobe-ui windows | grep -q todo");
  await run("madobe-ui tree todo | grep -q i1");
  await run("madobe-ui --help | grep -q notifications");
  await page.evaluate(() => {
    window.platform.services.setGrant("todo", "notifications", "granted");
    const svc = window.platform.services.servicesFor("todo", "todo");
    svc.notify("guest-note-first", "guest-body-first");
    svc.notify("guest-note-latest", "guest-body-latest");
  });
  await run("madobe-ui notifications > /tmp/madobe-notices.json && grep -q guest-body-first /tmp/madobe-notices.json && grep -q guest-body-latest /tmp/madobe-notices.json");
  const initial = await page.evaluate(() => window.agent.getTree("todo")[0].nodes.find(n => n.id === "i1").checked);
  await run("madobe-ui click todo i1 | grep -q pending");
  assert.equal(await page.evaluate(() => window.agent.getTree("todo")[0].nodes.find(n => n.id === "i1").checked), initial);
  await page.locator('[data-center="activity"]').click();
  const proposal = page.locator("#proposals .card").filter({ hasText: "Linux · click todo/i1" });
  const approve = proposal.locator('[data-op="approve"]');
  const id = await approve.getAttribute("data-id");
  await run(`madobe-ui approve ${id} | grep -q Unknown`);
  await approve.click();
  await run(`madobe-ui status ${id} | grep -q done`);
  assert.equal(await page.evaluate(() => window.agent.getTree("todo")[0].nodes.find(n => n.id === "i1").checked), !initial);

  await run("madobe-ui --agent launch todo | grep -q done");
  const agentId = await page.evaluate(() => window.agent.workspace.windows().find(w => w.id.startsWith("todo")).id);
  await run(`madobe-ui --agent set ${agentId} input Linux-guest | grep -q done`);
  assert.equal(await page.evaluate(id => window.agent.workspace.getTree(id)[0].nodes.find(n => n.id === "input").value, agentId), "Linux-guest");

  await run("madobe-ui click settings telemetry | grep -q pending");
  await page.locator('[data-center="settings"]').click();
  await access.uncheck();
  await page.locator('[data-center="activity"]').click();
  assert.equal(await page.locator("#proposals .card").filter({ hasText: "Linux · click settings/telemetry" }).locator('[data-op="approve"]').count(), 0);
  await run("madobe-ui windows | grep -q Control");
  await run("madobe-ui notifications | grep -q Control");
  console.log("ok   guest semantic inspection, grouped notifications, gated personal actions, agent workspace action, and access revocation");
} finally {
  await browser.close();
}
