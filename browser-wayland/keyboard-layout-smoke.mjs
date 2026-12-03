import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const base = process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/";
  for (const [layout, quote, shifted, control] of [
    ["browser", "apostrophe", "quotedbl", "c"],
    ["dvorak", "apostrophe", "quotedbl", "j"],
    ["us", "q", "Q", "c"],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1250, height: 900 } });
    await page.goto(new URL("?keymap=" + layout, base).href);
    await page.locator("#status[data-ready]").waitFor();
    await page.locator("#desktop canvas[tabindex]").first().click();
    const cdp = await page.context().newCDPSession(page);
    async function key(code, key, modifiers = 0) {
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code, key, modifiers });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", code, key, modifiers });
    }
    async function keysym(name) {
      await page.waitForFunction(name => document.querySelector("#log").textContent.includes("sym: " + name + " "), name, { timeout: 3500 });
    }
    await key("KeyQ", "'");
    await keysym(quote);
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "ShiftLeft", key: "Shift", modifiers: 8 });
    await key("KeyQ", '"', 8);
    await keysym(shifted);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", code: "ShiftLeft", key: "Shift" });
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "ControlLeft", key: "Control", modifiers: 2 });
    await key("KeyC", layout === "browser" ? "c" : "j", 2);
    await keysym(control);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", code: "ControlLeft", key: "Control" });
    assert.ok((await page.locator("#log").textContent()).includes("Control"));
    await page.close();
  }
  const terminal = await browser.newPage();
  await terminal.goto(new URL("?app=foot", base).href);
  await terminal.locator("#status[data-shell]").waitFor();
  await terminal.locator("#desktop canvas[tabindex]").first().click();
  await typeShellCommand(terminal, 'read value; printf "\\033]2;ime-%s\\007" "$value"');
  await terminal.keyboard.press("Enter");
  const ime = await terminal.context().newCDPSession(terminal);
  await ime.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "KeyQ", key: "'" });
  await ime.send("Input.dispatchKeyEvent", { type: "keyUp", code: "KeyQ", key: "'" });
  await ime.send("Input.imeSetComposition", { text: "にほんご", selectionStart: 4, selectionEnd: 4 });
  await ime.send("Input.insertText", { text: "日本語" });
  await terminal.keyboard.press("Enter");
  await terminal.waitForFunction(() => document.title === "ime-'日本語");
  console.log("wland: browser, Dvorak and US layouts reach wev with shift and control; foot commits Japanese after remapped input");
} finally {
  await browser.close();
}
