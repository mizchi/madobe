// 窓のドラッグ&ドロップによる分割の通し確認。--video で動画 (webm と gif) を screenshots/ に保存する。
// 使い方: pnpm build && node e2e/dnd.cjs [--video]
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..', 'www');
const shotsDir = path.join(__dirname, '..', 'screenshots');
const server = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0];
  const file = path.join(root, pathname === '/' ? 'index.html' : pathname);
  if (!file.startsWith(root) || !fs.existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(fs.readFileSync(file));
});
const video = process.argv.includes('--video');
let failures = 0;
let page;
async function step(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
    // まれに失敗することがあった (2026-11-22、全スイートを続けて流したとき 1 回)。再現したときに調べられるよう、状態を残す
    try {
      fs.mkdirSync(shotsDir, { recursive: true });
      const safe = name.replace(/[^\p{L}\p{N}]+/gu, '_').slice(0, 40);
      await page.screenshot({ path: path.join(shotsDir, `FAIL-${safe}.png`) });
      fs.writeFileSync(path.join(shotsDir, `FAIL-${safe}.json`), JSON.stringify(await page.evaluate(() => ({ layout: window.shell.getLayout(), frame: window.lastFrame && { animating: window.lastFrame.animating, windows: window.lastFrame.windows.map((w) => ({ app: w.app, tile: w.tile })) }, drag: window.shell.windowDrag() })), null, 1));
    } catch {
      /* 記録できなくても続ける */
    }
  }
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.mkdirSync(shotsDir, { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1680, height: 900 },
    ...(video ? { recordVideo: { dir: shotsDir, size: { width: 1680, height: 900 } } } : {}),
  });
  page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`http://127.0.0.1:${server.address().port}/?layout=tile`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForFunction(() => window.lastFrame);

  const canvasBox = () => page.evaluate(() => document.getElementById('screen').getBoundingClientRect().toJSON());
  const tile = async (app) => {
    const c = await canvasBox();
    const t = await page.evaluate((app) => window.lastFrame.windows.find((w) => w.app === app).tile, app);
    return { x: c.left + t.x, y: c.top + t.y, w: t.w, h: t.h };
  };
  const lock = app => page.locator(`[data-float-win="${app}"]`);
  const toggleLock = async app => {
    const t = await tile(app);
    await page.mouse.click(t.x + 16, t.y + 15);
  };
  // 手を離した直後は次のフレームがまだ描かれていないので、少し待ってから「止まった」を確かめる
  const settle = async () => {
    await page.waitForTimeout(100);
    await page.waitForFunction(() => !window.lastFrame.animating && !window.shell.windowDrag(), null, { timeout: 3000 });
  };
  const leaves = () => page.evaluate(() => {
    const walk = (n) => (n.kind === 'leaf' ? n.app : { [n.dir]: [walk(n.a), walk(n.b)] });
    return walk(window.shell.tiles);
  });
  /** タイトルバーを掴んで (tx, ty) まで、人の手のようにゆっくり運ぶ */
  const drag = async (app, tx, ty, { release = true, shot } = {}) => {
    const t = await tile(app);
    await page.mouse.move(t.x + 70, t.y + 14);
    await page.mouse.down();
    await page.mouse.move(t.x + 80, t.y + 20, { steps: 3 });
    await page.mouse.move(tx, ty, { steps: 30 });
    await page.waitForTimeout(350); // プレビューが収まるのを待つ
    if (shot) await page.screenshot({ path: path.join(shotsDir, shot) });
    const g = await page.evaluate(() => window.shell.windowDrag());
    if (release) await page.mouse.up();
    return g;
  };

  await step('初期配置: 左に Todo、右に Settings / Notes', async () => {
    assert.deepEqual(await leaves(), { row: ['todo', { column: ['settings', 'notes'] }] });
  });

  await step('Todo を Notes の右端へ: 青いプレビュー → 離すと Notes を左右に分割', async () => {
    const n = await tile('notes');
    const g = await drag('todo', n.x + n.w - 50, n.y + n.h / 2, { shot: 'dnd-1-preview-right.png' });
    assert.deepEqual(g.drop, { kind: 'split', target: 'notes', edge: 'right' });
    assert.equal(g.valid, true);
    await settle();
    assert.deepEqual(await leaves(), { column: ['settings', { row: ['notes', 'todo'] }] });
    await page.screenshot({ path: path.join(shotsDir, 'dnd-2-after-right.png') });
  });

  await step('Settings を外周の左の帯へ: 全体の左に置く', async () => {
    const c = await canvasBox();
    const g = await drag('settings', c.left + 12, c.top + c.height / 2, { shot: 'dnd-3-preview-root-left.png' });
    assert.deepEqual(g.drop, { kind: 'split', target: null, edge: 'left' });
    assert.equal(g.valid, true, g.reason);
    await settle();
    assert.deepEqual(await leaves(), { row: ['settings', { row: ['notes', 'todo'] }] });
  });

  await step('Notes を Todo の中央へ: 入れ替え', async () => {
    const t = await tile('todo');
    const g = await drag('notes', t.x + t.w / 2, t.y + t.h / 2);
    assert.deepEqual(g.drop, { kind: 'swap', target: 'todo' });
    await settle();
    assert.deepEqual(await leaves(), { row: ['settings', { row: ['todo', 'notes'] }] });
  });

  await step('Todo を Settings の下端へ: 上下に分割', async () => {
    const s = await tile('settings');
    const g = await drag('todo', s.x + s.w / 2, s.y + s.h - 50);
    assert.deepEqual(g.drop, { kind: 'split', target: 'settings', edge: 'bottom' });
    await settle();
    assert.deepEqual(await leaves(), { row: [{ column: ['settings', 'todo'] }, 'notes'] });
  });

  await step('最小幅を下回る分割は赤いプレビューになり、離しても変わらない', async () => {
    await page.setViewportSize({ width: 1000, height: 900 });
    try {
      await page.waitForTimeout(200);
      const before = await leaves();
      const n = await tile('notes');
      const g = await drag('todo', n.x + n.w - 40, n.y + n.h / 2, { release: false, shot: 'dnd-4-invalid.png' });
      assert.equal(g.valid, false);
      assert.match(g.reason, /最小幅/);
      assert.equal(await page.evaluate(() => window.lastFrame.cursor), 'not-allowed');
      await page.mouse.up();
      await settle();
      assert.deepEqual(await leaves(), before);
    } finally {
      await page.mouse.up();
      await page.setViewportSize({ width: 1680, height: 900 });
    }
  });

  // ---- ここからは各パターンを初期配置から試す ----
  const reset = async () => {
    await page.evaluate(() => {
      const s = window.shell;
      s.tiles = { kind: 'split', dir: 'row', ratio: 0.5, a: { kind: 'leaf', app: 'todo' }, b: { kind: 'split', dir: 'column', ratio: 0.5, a: { kind: 'leaf', app: 'settings' }, b: { kind: 'leaf', app: 'notes' } } };
      s.minimized = [];
      s.zoomed = null;
      s.previewMode = 'overlay';
      s.onChange();
    });
    await page.evaluate(() => (document.getElementById('live').checked = false));
    await settle();
  };
  const all = () => page.evaluate(() => window.shell.getLayout());

  await step('タブ: Todo を Notes のタイトルバーへ → タブになり、タブを押すと切り替わる', async () => {
    await reset();
    const n = await tile('notes');
    const g = await drag('todo', n.x + n.w / 2, n.y + 12, { shot: 'dnd-5-preview-tab.png' });
    assert.deepEqual(g.drop, { kind: 'tab', target: 'notes' });
    await settle();
    assert.deepEqual(await leaves(), { column: ['settings', 'todo'] });
    const c = await canvasBox();
    const tabPos = await page.evaluate(() => {
      const r = document.getElementById('screen').getBoundingClientRect();
      const op = window.shell.frame(r.width, r.height, performance.now()).ops.find((o) => o[0] === 'text' && o[1].str === 'Notes');
      return { x: op[1].x, y: op[1].y };
    });
    await page.mouse.click(c.left + tabPos.x + 5, c.top + tabPos.y);
    await settle();
    assert.deepEqual(await leaves(), { column: ['settings', 'notes'] });
    await page.screenshot({ path: path.join(shotsDir, 'dnd-6-tabs.png') });
  });

  await step('差し込み: Notes を左右の境界へ → 両側が場所を空け、3 列になる', async () => {
    await reset();
    const t = await tile('todo');
    const g = await drag('notes', t.x + t.w + 4, t.y + t.h / 2, { shot: 'dnd-7-insert.png' });
    assert.deepEqual(g.drop, { kind: 'insert', path: [] });
    assert.equal(g.valid, true, g.reason);
    await settle();
    assert.deepEqual(await leaves(), { row: ['todo', { row: ['notes', 'settings'] }] });
  });

  await step('最小化: Settings を下の受け口へ → ドックに入り、札を押すと戻る', async () => {
    await reset();
    const c = await canvasBox();
    const g = await drag('settings', c.left + c.width / 2, c.top + c.height - 66, { shot: 'dnd-8-minimize.png' });
    assert.deepEqual(g.drop, { kind: 'minimize' });
    await settle();
    assert.deepEqual((await all()).minimized, ['settings']);
    await page.screenshot({ path: path.join(shotsDir, 'dnd-9-dock.png') });
    await page.mouse.click(c.left + 40, c.top + c.height - 28);
    await settle();
    assert.deepEqual((await all()).minimized, []);
  });

  await step('ズーム: タイトルバーのダブルクリックで全体に広がり、Esc で戻る', async () => {
    await reset();
    const t = await tile('todo');
    await page.mouse.dblclick(t.x + t.w / 2, t.y + 12);
    await settle();
    assert.equal((await all()).zoomed, 'todo');
    await page.screenshot({ path: path.join(shotsDir, 'dnd-10-zoom.png') });
    await page.keyboard.press('Escape');
    await settle();
    assert.equal((await all()).zoomed, null);
  });

  await step('ライブプレビュー: 離す前からほかの窓が場所を空ける', async () => {
    await reset();
    await page.check('#live');
    const n = await tile('notes');
    const before = await tile('settings');
    const g = await drag('todo', n.x + n.w - 50, n.y + n.h / 2, { release: false, shot: 'dnd-11-live.png' });
    assert.equal(g.valid, true);
    const during = await tile('settings');
    assert.ok(during.w > before.w + 200, `Settings が広がって見える (${before.w} → ${during.w})`);
    await page.mouse.up();
    await settle();
    assert.deepEqual(await leaves(), { column: ['settings', { row: ['notes', 'todo'] }] });
  });

  await step('agent: レイアウトの提案を破線でプレビューし、承認で実行する', async () => {
    await reset();
    await page.click('#center-developer > summary');
    await page.click('#sampleLayout');
    await page.click('#propose');
    await page.waitForSelector('#proposals button[data-op="approve"]');
    assert.deepEqual(await leaves(), { row: ['todo', { column: ['settings', 'notes'] }] }, '承認までは変わらない');
    await page.screenshot({ path: path.join(shotsDir, 'dnd-12-agent-layout.png') });
    await page.click('#proposals button[data-op="approve"]');
    await settle();
    const l = await all();
    assert.deepEqual(l.minimized, ['settings']);
    assert.equal(l.tiles.kind, 'leaf');
    assert.deepEqual(l.tiles.tabs, ['notes', 'todo']);
  });

  await step('キー操作: Alt+→ で隣と入れ替える', async () => {
    await reset();
    const t = await tile('todo');
    await page.mouse.click(t.x + t.w / 2, t.y + t.h - 30);
    await page.keyboard.press('Alt+ArrowRight');
    await settle();
    assert.deepEqual(await leaves(), { row: ['settings', { column: ['todo', 'notes'] }] });
  });

  await step('下段の窓を引き離して移動し、自動整列・再読込後は最後の通常サイズに戻る', async () => {
    await page.evaluate(() => localStorage.clear());
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => window.lastFrame);
    const before = await tile('notes');
    const x = before.x + 70, y = before.y + 14;
    assert.equal(await lock('notes').getAttribute('aria-pressed'), 'true');
    await drag('notes', x, y + 85);
    await settle();
    assert.deepEqual(await tile('notes'), before, '初期状態ではドラッグで位置が変わらない');
    await toggleLock('notes');
    await page.waitForSelector('[data-float-win=notes][aria-pressed=false]');
    await page.screenshot({ path: path.join(shotsDir, 'dnd-15-unlocked-window.png') });
    await drag('notes', x, y + 85, { release: false, shot: 'dnd-13-detached.png' });
    const moving = await tile('notes');
    assert.ok(moving.w < before.w && moving.h < before.h);
    assert.ok(Math.abs(moving.y - before.y - 85) < 1, 'タイトルバーがドラッグについてくる');
    await page.mouse.up();
    await settle();
    assert.deepEqual(await tile('notes'), moving);

    const east = moving.x + moving.w - 2, mid = moving.y + 80;
    await page.mouse.move(east, mid);
    await page.mouse.down();
    await page.mouse.move(east - 60, mid, { steps: 5 });
    await page.mouse.up();
    await settle();
    const resized = await tile('notes');
    assert.ok(Math.abs(resized.w - moving.w + 60) < 1);

    await page.click('#arrange-windows');
    await settle();
    await page.reload();
    await page.waitForFunction(() => window.lastFrame);
    const attached = await tile('notes');
    assert.deepEqual(attached, before);
    assert.equal(await lock('notes').getAttribute('aria-pressed'), 'false');
    await drag('notes', attached.x + 70, attached.y + 99);
    await settle();
    const restored = await tile('notes');
    assert.equal(restored.w, resized.w);
    assert.equal(restored.h, resized.h);
    await toggleLock('notes');
    await page.waitForSelector('[data-float-win=notes][aria-pressed=true]');
    await drag('notes', restored.x + 115, restored.y + 30);
    await settle();
    assert.deepEqual(await tile('notes'), restored, '再ロックすると現在の位置で固定する');
  });

  await step('上端の中央は最大化、ペーンの中央はその縦枠へ配置', async () => {
    await page.goto(`http://127.0.0.1:${server.address().port}/?session=off`);
    await page.waitForFunction(() => window.lastFrame);
    const c = await canvasBox();
    const notes = await tile('notes');
    const todo = await tile('todo');
    await lock('todo').press('Enter');
    await page.waitForSelector('[data-float-win=todo][aria-pressed=false]');
    assert.equal(await lock('todo').evaluate(el => el === document.activeElement), true);
    const outline = rect => page.waitForFunction(expected => {
      const canvas = document.getElementById('screen').getBoundingClientRect();
      return window.shell.frame(canvas.width, canvas.height, performance.now()).ops.some(([kind, r]) =>
        kind === 'rect' && r.stroke === 'accent' && r.dash &&
        Math.abs(canvas.left + r.x - expected.x) < 1 && Math.abs(canvas.top + r.y - expected.y) < 1 &&
        Math.abs(r.w - expected.w) < 1 && Math.abs(r.h - expected.h) < 1);
    }, rect);
    await page.mouse.move(todo.x + 70, todo.y + 15);
    await page.mouse.down();
    await page.mouse.move(c.left + c.width / 2, c.top + 3, { steps: 12 });
    await outline({ x: c.left + 8, y: c.top + 8, w: c.width - 16, h: c.height - 16 });
    await page.mouse.move(notes.x + notes.w / 2, notes.y + notes.h / 2, { steps: 12 });
    await outline(notes);
    await page.screenshot({ path: path.join(shotsDir, 'dnd-14-pane-snap.png') });
    await page.mouse.up();
    await settle();
    assert.deepEqual(await tile('todo'), notes);
    assert.equal(await page.evaluate(() => window.shell.zoomed), null);
  });

  await step('ページエラーなし', async () => assert.deepEqual(errors, []));
  const v = page.video();
  await context.close();
  await browser.close();
  server.close();
  if (video && v) {
    const webm = path.join(shotsDir, 'dnd.webm');
    fs.renameSync(await v.path(), webm);
    const gif = path.join(shotsDir, 'dnd.gif');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', webm, '-vf', 'fps=20,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4', gif]);
    console.log(`video: ${webm}\ngif:   ${gif}`);
  }
  console.log(failures ? `${failures} failed` : 'all passed');
  process.exit(failures ? 1 : 0);
})();
