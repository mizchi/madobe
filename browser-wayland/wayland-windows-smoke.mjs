import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { typeShellCommand } from "./terminal-input.mjs";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 940 }, colorScheme: "light" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(process.argv[2] ?? "http://127.0.0.1:4173/desktop/");
  const launch = page.locator('[data-launch="wayland"]');
  const guest = page.frameLocator('iframe.wayland-session');
  const tiles = guest.locator('[data-wayland-tile]');
  const screen = id => guest.locator(`[data-wayland-tile="${id}"] .wland-window canvas[tabindex]`).first();
  const color = id => screen(id).evaluate(canvas => [...canvas.getContext("2d").getImageData(4, canvas.height - 4, 1, 1).data]);
  const run = async (id, command) => {
    await screen(id).click({ position: { x: 20, y: 30 } });
    await typeShellCommand(page, command);
    await page.keyboard.press("Enter");
  };
  const title = async (id, prefix) => {
    const button = page.locator(`[data-show-win="${id}"]`);
    await button.filter({ hasText: new RegExp('^' + prefix + '-[0-9]+$') }).waitFor({ state: 'attached' });
    return (await button.textContent()).split('-').at(-1);
  };
  const shellTitle = async (id, prefix) => {
    await run(id, `printf "\\033]2;${prefix}-%s\\007" "$$"`);
    return title(id, prefix);
  };
  const ansiRed = async (id, expected) => {
    await run(id, 'printf "\\033[41m    \\033[0m\\n"');
    await page.waitForFunction(({ id, expected }) => {
      const doc = document.querySelector('.wayland-session').contentDocument;
      const canvas = doc.querySelector(`[data-wayland-tile="${id}"] canvas[tabindex]`);
      const pixels = canvas.getContext('2d').getImageData(8, 0, 1, canvas.height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] === expected[0] && pixels[i + 1] === expected[1] && pixels[i + 2] === expected[2]) return true;
      }
      return false;
    }, { id, expected });
  };
  await launch.click({ timeout: 2500 });
  await screen('wayland').waitFor();
  assert.deepEqual(await color('wayland'), [255, 255, 255, 255]);
  await ansiRed('wayland', [166, 37, 33]);
  await page.locator('[data-center="settings"]').click();
  await page.selectOption('#theme', 'dark');
  await page.selectOption('#accent', 'teal');
  await page.locator('#center-apps > summary').click();
  await page.locator('#center-windows > summary').click();
  await launch.click();
  await screen('wayland-2').waitFor();
  assert.deepEqual(await color('wayland-2'), [31, 34, 43, 255]);
  assert.deepEqual(await color('wayland'), [255, 255, 255, 255]);
  await ansiRed('wayland-2', [255, 122, 112]);
  assert.equal(await page.locator('iframe.wayland-session').count(), 1);
  const first = await shellTitle('wayland', 'first');
  const second = await shellTitle('wayland-2', 'before');
  assert.notEqual(second, first);
  const geometry = async prefix => {
    await run('wayland-2', `printf "\\033]2;${prefix}-%s\\007" "$(stty size)"`);
    const button = page.locator('[data-show-win="wayland-2"]').filter({ hasText: new RegExp('^' + prefix + '-[0-9]+ [0-9]+$') });
    await button.waitFor({ state: 'attached' });
    return (await button.textContent()).slice(prefix.length + 1);
  };
  await page.waitForFunction(() => !window.lastFrame.animating);
  const before = await geometry('grid-before');
  const beforeWidth = await screen('wayland-2').evaluate(canvas => canvas.width);
  await page.locator('[data-zoom-win="wayland-2"]').click();
  await page.waitForFunction(() => window.shell.zoomed === 'wayland-2' && !window.lastFrame.animating);
  await screen('wayland').waitFor({ state: 'hidden' });
  await page.waitForFunction(width => {
    const doc = document.querySelector('iframe.wayland-session')?.contentDocument;
    return doc?.querySelector('[data-wayland-tile="wayland-2"] .wland-window canvas[tabindex]')?.width > width;
  }, beforeWidth);
  const after = await geometry('grid-after');
  assert.notEqual(after, before);
  await page.keyboard.press('Alt+KeyE');
  await screen('wayland').waitFor();
  await typeShellCommand(page, 'printf "\\033]2;arranged-%s\\007" "$$"');
  await page.keyboard.press('Enter');
  assert.equal(await title('wayland-2', 'arranged'), second);
  await page.locator('[data-close-win="wayland"]').click();
  await screen('wayland').waitFor({ state: 'detached' });
  assert.equal(await shellTitle('wayland-2', 'after'), second);
  await run('wayland-2', 'echo kept >/tmp/madobe-test-session; /wev >/tmp/madobe-test-wev.log 2>&1 &');
  await page.locator('[data-show-win="wayland"]').filter({ hasText: 'wev' }).waitFor();
  assert.equal(await tiles.count(), 2);

  await page.locator('[data-close-win="wayland-2"]').click();
  await screen('wayland-2').waitFor({ state: 'detached' });
  await page.locator('[data-close-win="wayland"]').click();
  await tiles.waitFor({ state: 'detached' });
  assert.equal(await guest.locator('#status').getAttribute('data-phase'), 'running');
  await launch.click();
  await screen('wayland').waitFor();
  await run('wayland', 'test -f /tmp/madobe-test-session && printf "\\033]2;preserved\\007"');
  await page.locator('[data-show-win="wayland"]').filter({ hasText: 'preserved' }).waitFor();
  await page.locator('#stop-wayland').click();
  await page.locator('iframe.wayland-session').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log({ independentWindows: true, samePidAfterClose: true, before, after, guestWindow: true, lightAndDarkPixels: true, sameVmAfterAllWindowsClose: true, explicitSessionStop: true });
} finally {
  await browser.close();
}
