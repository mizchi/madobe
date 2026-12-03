import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const url = new URL(process.argv[2] ?? 'http://127.0.0.1:4173/desktop/');
url.searchParams.set('layout', 'tile');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  try {
    const page = await browser.newPage({ viewport: { width: 1450, height: 850 } });
    await page.goto(url.href);
    await page.waitForSelector('#openWins [data-show-win]');
    await page.locator('#center-toggle').evaluate(button => { if (button.getAttribute('aria-expanded') === 'false') button.click(); });
    await page.locator('#sink').focus();
    await page.keyboard.press('F6');
    for (let i = 0; i < 25 && !await page.locator('#window-search').evaluate(el => document.activeElement === el); i++) {
      await page.keyboard.press('Tab');
    }
    assert.equal(await page.locator('#window-search').evaluate(el => document.activeElement === el), true);
    const first = page.locator('#openWins [data-show-win]').first();
    const id = await first.getAttribute('data-show-win');
    await page.locator(`[data-min-win="${id}"]`).click();
    const search = page.locator('#window-search');
    await search.fill(id);
    await search.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.shell.focusedWindow), id);
    assert.equal(await page.evaluate(id => window.shell.minimized.includes(id), id), false);
    const other = await page.locator('#openWins [data-show-win]').nth(1).getAttribute('data-show-win');
    const error = await page.evaluate(({ id, other }) => window.shell.applyLayout({ type: 'move', app: other, drop: { kind: 'tab', target: id } }, 'human'), { id, other });
    assert.equal(error, '');
    await page.locator(`[data-show-win="${id}"]`).locator('..').getByText('非表示のタブ').waitFor();
    await search.fill(id);
    await search.press('Enter');
    assert.equal(await page.evaluate(() => window.shell.focusedWindow), id);
    await page.locator(`[data-zoom-win="${id}"]`).click();
    const before = await page.evaluate(() => window.shell.getLayout());
    await page.locator('#arrange-windows').click();
    assert.equal(await page.evaluate(() => window.shell.zoomed), null);
    await page.locator('#undo-arrange').click();
    assert.deepEqual(await page.evaluate(() => window.shell.getLayout()), before);
    console.log('ok   keyboard search restores minimized and inactive tabbed windows; Undo restores the arrangement');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
