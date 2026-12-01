// Select a local file, edit it in the Wayland terminal and download the bytes.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
base.searchParams.set("share", "1");
base.searchParams.set("handoff", "1");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const runtime of ["odin", "unkernel"]) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 920 } });
    if (process.env.VERBOSE) page.on("console", (m) => console.log(m.text()));
    try {
      base.searchParams.set("runtime", runtime);
      await page.goto(base.href);
      await page.locator('[data-launch="linux"]').click();
      const guest = page.frameLocator("iframe.linux-surface");
      await guest.locator("#status[data-share][data-shell],#status[data-error]").waitFor();
      assert.equal(
        await guest.locator("#status").getAttribute("data-error"),
        null,
        await guest.locator("#status").textContent(),
      );
      const panel = guest.locator("#shared-files");
      await panel.locator("summary").click();
      await panel
        .locator('input[type="file"]')
        .setInputFiles({ name: "素材.in", mimeType: "text/plain", buffer: Buffer.from("ブラウザから\n") });
      await panel.locator("output").filter({ hasText: "/shared/素材.in" }).waitFor();
      await panel.locator("summary").click();
      await guest.locator("#desktop").click();
      await typeShellCommand(
        page,
        `cat /shared/*.in > /shared/result.txt && echo from-linux >> /shared/result.txt && printf '\\033]2;shared-ready\\007'`,
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector("iframe")?.contentDocument?.title === "shared-ready",
      );
      await guest.locator("#handoff").click();
      const target = runtime === "odin" ? "unkernel" : "odin";
      await guest.locator('#status[data-ready][data-runtime="' + target + '"]').waitFor();
      await guest.locator("#handoff:not([disabled])").waitFor();
      await page.waitForFunction(
        () => document.querySelector("iframe")?.contentDocument?.title === "shared-ready",
      );
      await guest.locator("#desktop").click();
      await typeShellCommand(
        page,
        `printf '\\033]2;writing-shared\\007'; echo after-switch >> /shared/result.txt && printf '\\033]2;shared-resumed\\007'`,
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector("iframe")?.contentDocument?.title === "shared-resumed",
      );
      await panel.locator("summary").click();
      await panel.locator('input[name="path"]').fill("result.txt");
      const saved = page.waitForEvent("download");
      await panel.locator("button").click();
      const artifact = await saved;
      assert.equal(artifact.suggestedFilename(), "result.txt");
      assert.equal(await readFile(await artifact.path(), "utf8"), "ブラウザから\nfrom-linux\nafter-switch\n");
      console.log(JSON.stringify({ runtime, upload: "素材.in", download: artifact.suggestedFilename() }));
    } catch (error) {
      const ui = page.frameLocator("iframe.linux-surface");
      console.error(
        await ui
          .locator("body")
          .evaluate((el) => ({
            title: el.ownerDocument.title,
            focus: el.ownerDocument.activeElement?.outerHTML.slice(0, 160),
          }))
          .catch(() => ({})),
      );
      console.error(
        await ui
          .locator("#status")
          .textContent({ timeout: 2000 })
          .catch(() => ""),
        await ui
          .locator("#log")
          .textContent({ timeout: 2000 })
          .catch(() => ""),
      );
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
