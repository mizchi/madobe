// Switch the VM under an actual Wayland foot window twice. Check both the
// already painted window and commands typed into the original shell.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";
const url = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
url.searchParams.set("handoff", "1");
url.searchParams.set("terminal", "foot");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const initial of ["odin", "unkernel"]) {
    url.searchParams.set("runtime", initial);
    const page = await browser.newPage({ viewport: { width: 1600, height: 920 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url.href);
    await page.waitForFunction(() => crossOriginIsolated);
    await page.locator('[data-launch="linux"]').click();
    const linux = page.frameLocator("iframe.linux-surface");
    const status = linux.locator("#status");
    await linux.locator("#status[data-shell]").waitFor();
    assert.equal(await status.getAttribute("data-cpus"), "1");
    const frame = page.frames().find((frame) => frame.parentFrame() && frame.url().includes("app=foot"));
    const command = async (text) => {
      await linux.locator("#desktop").click();
      await typeShellCommand(page, text);
      await page.keyboard.press("Enter");
    };
    const title = (prefix) =>
      frame.waitForFunction((prefix) => document.title.startsWith(prefix), prefix).then(() => frame.title());
    const verifyNetwork = url.searchParams.get("net") === "fetch"
      ? "wget -qO /tmp/revisions http://madobe.test/boot-revisions.json && grep -q guest-kernel /tmp/revisions && "
      : "";
    await command(verifyNetwork + 'cd /tmp; export MARK=across; echo state >hand-off; printf "\\033]2;before-%s\\007" "$$"');
    const before = await title("before-");
    const pixels = () =>
      frame.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const canvas = [...document.querySelectorAll("#desktop canvas")].sort(
          (a, b) => b.width * b.height - a.width * a.height,
        )[0];
        // During a reconnect foot can acknowledge a new outer size before
        // painting the rest of the surface. The shell transcript stays at its origin.
        const data = canvas.getContext("2d").getImageData(0,0,Math.min(480,canvas.width),Math.min(160,canvas.height)).data;
        const samples = [];
        for (let i = 0; i < data.length; i += 4 * 7)
          samples.push(((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3));
        return samples;
      });
    const pid = before.split("-")[1];
    const times = [];
    for (const [i, target] of [initial === "odin" ? "unkernel" : "odin", initial].entries()) {
      const prior = await pixels();
      assert.ok(new Set(prior).size >= 3, "Expected rendered terminal content");
      await linux.locator("#handoff").click();
      await linux
        .locator('#status[data-runtime="' + target + '"][data-shell], #status[data-error]')
        .waitFor();
      assert.equal(await status.getAttribute("data-error"), null, await status.textContent());
      // wlandr replays its title and pixels before the new browser accepts input.
      assert.equal(await frame.title(), i === 0 ? before : "m0-" + pid + "-across-/tmp-state");
      const next = await pixels();
      assert.equal(prior.length, next.length);
      assert.ok(
        prior.filter((v, index) => v === next[index]).length / prior.length > 0.97,
        "Restored terminal pixels changed",
      );
      await command(verifyNetwork + 'printf "\\033]2;m' + i + '-%s-%s-%s-%s\\007" "$$" "$MARK" "$PWD" "$(cat hand-off)"');
      assert.equal(await title("m" + i + "-"), "m" + i + "-" + pid + "-across-/tmp-state");
      times.push(
        await frame.evaluate(() => Math.round(performance.getEntriesByName("linux.handoff").at(-1).duration)),
      );
    }
    await command("exit");
    await linux.locator("#restart").waitFor({ state: "visible" });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ initial, pid, roundTripMs: times }));
    await page.close();
  }
} finally {
  await browser.close();
}
