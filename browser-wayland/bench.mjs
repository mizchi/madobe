import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { observeLinuxLaunch, readLaunchTime } from "./launch-time.mjs";
import { measureLongOutput, measureShellReply } from "./terminal-input.mjs";

const urls = process.argv.slice(2).map(raw => new URL(raw));
if (!urls.length) urls.push(new URL("http://127.0.0.1:4173/?app=foot"));
if (urls.length > 2) throw new Error("Pass one URL, or two URLs for an interleaved comparison");
const count = Number(process.env.RUNS || 5);
if (!Number.isSafeInteger(count) || count < 1) throw new Error("RUNS must be a positive integer");

async function sample(result, run) {
  const url = new URL(result.url);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM,
    args: url.searchParams.get("backend") === "odin-gpu" ? ["--enable-unsafe-webgpu", "--use-angle=swiftshader"] : [],
  });
  try {
    result.browser = browser.version();
    const page = await browser.newPage({ viewport: { width: 1600, height: 920 } });
    await observeLinuxLaunch(page);
    page.setDefaultTimeout(30000);
    await page.goto(url.href);
    await page.locator("#screen, #desktop").first().waitFor({ state: "attached" });
    const desktop = await page.locator("#screen").count() > 0;
    if (desktop && url.searchParams.get("backend") === "odin-gpu") {
      await page.waitForFunction(() => window.gpuInstances?.() > 0);
    }
    const terminal = desktop || ["foot", "pty"].includes(url.searchParams.get("app"));
    const ready = terminal ? "data-shell" : "data-ready";
    for (const cache of ["cold", "warm"]) {
      if (cache === "warm" && desktop) {
        await page.locator('[data-close-win="linux"]').click();
        await page.locator("iframe.linux-surface").waitFor({ state: "detached" });
      } else if (cache === "warm") await page.reload();
      let target = page.mainFrame();
      if (desktop) {
        await page.locator('[data-launch="linux"]').click();
        const tile = await page.locator("iframe.linux-surface").elementHandle();
        target = await tile.contentFrame();
        assert.ok(target, "Linux tile has no content frame");
        await target.waitForURL(u => ["foot", "pty"].includes(u.searchParams.get("app")));
      }
      await target.locator("#status[" + ready + "], #status[data-error]").waitFor();
      const status = target.locator("#status");
      assert.equal(await status.getAttribute("data-error"), null, await target.locator("#log").textContent() + await status.textContent());
      const ms = await target.evaluate(() => Object.fromEntries(performance.getEntriesByType("measure")
        .filter(e => e.name.startsWith("linux.")).map(e => [e.name.slice(6), Math.round(e.duration)])));
      if (desktop) ms.launchToShell = await readLaunchTime(page);
      async function bufferCounts() {
        if(!["copy","kwshm"].includes(url.searchParams.get("buffers"))) return;
        return status.evaluate(node => ({
          relay:Number(node.dataset.relayBytes??0), pixels:Number(node.dataset.bufferBytes??0),
          calls:Number(node.dataset.bufferReads??0),
        }));
      }
      const firstBuffers = await bufferCounts();
      if (terminal) {
        await target.locator("#desktop").click();
        const reply = await measureShellReply(page, target, "ack", "printf '\\033]2;ack\\007'");
        ms.firstKeyToReply = reply.firstKeyToTitle;
        ms.enterToReply = reply.enterToTitle;
        const bulk = await measureLongOutput(page, target);
        ms.output2000Lines = bulk.enterToTitle;
        ms.output2000Drawn = bulk.enterToPaint;
      }
      let cpu;
      if (["hybrid", "odin"].includes(url.searchParams.get("cpu")) && url.searchParams.get("runtime") !== "unkernel") {
        await target.locator("#status[data-cpu-reference]").waitFor();
        cpu = await status.evaluate(node => ({
          odin:Number(node.dataset.cpuInstructions),kwemu:Number(node.dataset.cpuReference),
          fallbacks:Number(node.dataset.cpuFallbacks),
          bulk:Number(node.dataset.cpuBulk??0),compiled:Number(node.dataset.cpuCompiled??0),
        }));
      }
      const buffers = firstBuffers ? {shell:firstBuffers,afterOutput:await bufferCounts()} : undefined;
      result.samples.push({run,cache,ms,...(cpu ? {cpu}: {}),...(buffers?{buffers}:{})});
    }
  } finally {
    await browser.close();
  }
}

function summarize(samples) {
  const summary = {};
  for (const cache of ["cold", "warm"]) {
    const group = samples.filter(s => s.cache === cache);
    summary[cache] = {};
    for (const key of Object.keys(group[0].ms)) {
      const values = group.map(s => s.ms[key]).sort((a, b) => a - b);
      const middle = Math.floor(values.length / 2);
      const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
      summary[cache][key] = { median, min: values[0], max: values.at(-1) };
    }
  }
  return summary;
}

const results = urls.map(url => ({ url: url.href, runs: count, samples: [] }));
for (let run = 1; run <= count; run++) {
  const order = run % 2 ? results : [...results].reverse();
  for (const result of order) await sample(result, run);
}
for (const result of results) result.summary = summarize(result.samples);
console.log(JSON.stringify(results.length === 1 ? results[0] : { order: "AB/BA", results }, null, 2));
