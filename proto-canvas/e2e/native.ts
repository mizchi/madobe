// ネイティブのホストの通し確認: Node のホスト (native/host.ts) + Odin の描画プロセス (wgpu-native)。ブラウザは使わない。
// 窓なし (オフスクリーン) で起動し、--control の標準入力から、描画プロセスが送るのと同じ形の入力を入れる。
// GPU はこの環境では lavapipe (ソフトウェアの Vulkan)。MCP のクライアントから AI としてつなぎ、人の承認はホストのパネルで行う。
// 使い方: native/build.sh で描画プロセスを作ってから  node e2e/native.ts [--shots]
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { PANEL_W } from '../native/panel.ts';
import { startNativeMcp } from './native-mcp.ts';

const root = path.join(import.meta.dirname, '..');
const shots = process.argv.includes('--shots');
const shotsDir = path.join(root, 'screenshots');
const tmp = mkdtempSync(path.join(tmpdir(), 'native-e2e-'));
const kvFile = path.join(tmp, 'kv.json');
const packaged = process.env.MADOBE_EXECUTABLE;
const executable = packaged ?? process.execPath;
const hostArgs = packaged ? [] : [path.join(root, 'native', 'host.ts')];
const env = { ...process.env, VK_ICD_FILENAMES: process.env.VK_ICD_FILENAMES ?? '/opt/lavapipe/lvp_icd.json' };
if (!existsSync(packaged ?? path.join(root, 'native', 'bin', 'renderer'))) {
  console.log('native/bin/renderer が無い。native/build.sh でビルドする');
  process.exit(1);
}

let failures = 0;
async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${String((e as Error).message).split('\n').join('\n     ')}`);
  }
}

type Rect = { x: number; y: number; w: number; h: number };
interface State {
  size: { w: number; h: number };
  workspace: number;
  windows: { id: string; title: string }[];
  focused: string | null;
  windowRects: Record<string, Rect>;
  ime: string;
  composition: { preedit: string; candidates: string[] } | null;
  panelFocus: string | null;
  panelScroll: number;
  buttons: { action: string; label: string; rect: Rect }[];
  texts: string[];
  ops: number;
  instances: number;
  gpuMs: number;
  proposals: { id: string; status: string }[];
  prompts: { id: string; status: string }[];
}

/** ホストを起こし、--control で話す */
async function startHost(extra: string[] = [], kv = kvFile, windowed = false) {
  const p = spawn(executable, [...hostArgs, ...(windowed ? [] : ['--headless', '1500x860']), '--control', '--kv', kv, ...extra], { env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
  // 終わったことは起こした時点から覚えておく (テストの途中で落ちても、stop が待ち続けないように)
  const exited = new Promise<number | null>((r) => p.on('exit', (code) => r(code)));
  p.stdin.on('error', () => {});
  const stderr: string[] = [];
  p.stderr.on('data', (d) => stderr.push(String(d)));
  const pending = new Map<number, (v: Record<string, unknown>) => void>();
  const events: Record<string, unknown>[] = [];
  let onEvent: ((v: Record<string, unknown>) => void) | null = null;
  createInterface({ input: p.stdout }).on('line', (l) => {
    const v = JSON.parse(l) as Record<string, unknown>;
    if (typeof v.id === 'number' && pending.has(v.id)) {
      pending.get(v.id)!(v);
      pending.delete(v.id);
    } else {
      events.push(v);
      onEvent?.(v);
    }
  });
  let seq = 0;
  const cmd = (c: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((ok, ng) => {
      const id = ++seq;
      const timer = setTimeout(() => ng(new Error(`応答が無い: ${JSON.stringify(c)}\n${stderr.join('')}`)), 20000);
      pending.set(id, (v) => {
        clearTimeout(timer);
        ok(v);
      });
      p.stdin.write(`${JSON.stringify({ ...c, id })}\n`);
    });
  const event = (t: string) =>
    new Promise<Record<string, unknown>>((ok, ng) => {
      const found = events.find((e) => e.t === t);
      if (found) {
        events.splice(events.indexOf(found), 1);
        return ok(found);
      }
      const timer = setTimeout(() => ng(new Error(`${t} が来ない\n${stderr.join('')}`)), 30000);
      onEvent = (e) => {
        if (e.t !== t) return;
        clearTimeout(timer);
        events.splice(events.indexOf(e), 1);
        onEvent = null;
        ok(e);
      };
    });
  const ready = await event('ready');
  const state = async () => (await cmd({ t: 'state' })) as unknown as State;
  const rects = async () => ((await cmd({ t: 'rects' })) as { rects: Record<string, Rect> }).rects;
  const click = async (x: number, y: number) => {
    await cmd({ t: 'down', x, y, clicks: 1 });
    await cmd({ t: 'up' });
  };
  const clickRect = (r: Rect) => click(r.x + r.w / 2, r.y + r.h / 2);
  const capture = async (file: string) => {
    const c = await cmd({ t: 'capture', path: file });
    assert.equal(c.ok, true, 'PNG を書けた');
  };
  const stop = async () => {
    if (p.exitCode === null && p.stdin.writable) p.stdin.write(`${JSON.stringify({ t: 'quit' })}\n`);
    const done = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 5000))]);
    if (done === 'timeout') {
      p.kill('SIGKILL');
      await exited;
    }
  };
  /** パネルのボタンを押す。出たばかりのボタンは押せない (0.5 秒) ので、少し待ってから押す */
  const press = async (action: string) => {
    await new Promise((r) => setTimeout(r, 600));
    const b = (await state()).buttons.find((b) => b.action === action);
    assert.ok(b, `パネルに ${action} がある`);
    await clickRect(b.rect);
  };
  return { p, ready, cmd, state, rects, click, clickRect, press, capture, stop, stderr };
}

/** Read the frames the host actually produced while input is arriving from the OS. */
async function waitForState(win: Awaited<ReturnType<typeof startHost>>, match: (s: State) => boolean, message: string) {
  const deadline = Date.now() + 7000;
  let state = await win.state();
  while (!match(state) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 40));
    state = await win.state();
  }
  assert.ok(match(state), message + ': ' + JSON.stringify(state.texts.slice(-20)));
}

async function fieldValue(win: Awaited<ReturnType<typeof startHost>>, app: string) {
  const { tree } = await win.cmd({ t: 'tree', app }) as { tree: { nodes: { id: string; value?: string }[] }[] };
  return tree[0].nodes.find(n => n.id === 'input')?.value;
}

if (process.argv.includes('--xwayland-window')) {
  const exec = promisify(execFile);
  await step('Sway の XWayland で配布版の窓を描画し、キーボード入力を受け取る', async () => {
    const win = await startHost(['--fresh'], path.join(tmp, 'xwayland.json'), true);
    try {
      assert.equal(win.ready.driver, 'x11');
      assert.match(String(win.ready.adapter), /Vulkan/);
      const { stdout: windowId } = await exec('xdotool', ['search', '--sync', '--onlyvisible', '--name', '^AI-native desktop$'], { timeout: 5000 });
      const { stdout: properties } = await exec('xprop', ['-id', windowId.trim(), 'WM_CLASS']);
      assert.match(properties, /WM_CLASS.*"renderer"/);

      await win.clickRect((await win.rects())['notes/input']);
      await waitForState(win, state => state.ime === 'ime-enable', 'Notes にフォーカス');
      await exec('wtype', ['-s', '450', '-d', '40', 'madobe-xwayland'], { timeout: 5000 });
      await waitForState(win, state => state.texts.includes('madobe-xwayland'), 'XWayland のキー入力が描画される');
      assert.equal(await fieldValue(win, 'notes'), 'madobe-xwayland');
      const file = path.join(tmp, 'xwayland.png');
      await win.capture(file);
      assert.ok(statSync(file).size > 20000);
    } finally {
      await win.stop();
    }
  });
  process.exit(failures ? 1 : 0);
}

if (process.argv.includes('--wayland-window')) {
  const exec = promisify(execFile);
  for (const backend of ['azookey', 'system']) await step(`Wayland のキー入力から ${backend} で「日本語」を確定する`, async () => {
    const win = await startHost(['--fresh', '--ime', backend], path.join(tmp, backend + '.json'), true);
    const typing = new AbortController();
    try {
      assert.equal(win.ready.driver, 'wayland');
      assert.match(String(win.ready.adapter), /Vulkan/);
      await win.clickRect((await win.rects())['notes/input']);
      await waitForState(win, s => s.ime === 'ime-enable', 'Notes にフォーカス');
      if (backend === 'system') {
        await exec('fcitx5-remote', ['-o']);
        await exec('fcitx5-remote', ['-s', 'mozc']);
        assert.equal((await exec('fcitx5-remote', ['-n'])).stdout.trim(), 'mozc');
      }
      // Keep one virtual keyboard connected through the entire composition.
      const setup = backend === 'system' ? ['-s', '450'] : [];
      const keys = exec('wtype', [...setup, '-d', '100', 'nihongo', '-s', '1200', '-k', 'space', '-s', '1200', '-k', 'Return',
        '-s', '900', 'tabi', '-s', '1000', 'sora', '-s', '900', '-k', 'Return', '-s', '600'], { signal: typing.signal });
      await Promise.all([keys, (async () => {
        await waitForState(win, s => s.texts.includes('にほんご'), '未確定の読み');
        assert.equal(await fieldValue(win, 'notes'), '');
        await waitForState(win, s => backend === 'azookey' ? !!s.composition?.candidates.includes('日本語') : s.texts.includes('日本語'), '変換候補');
        assert.equal(await fieldValue(win, 'notes'), '');
        const deadline = Date.now() + 7000;
        while ((await fieldValue(win, 'notes')) !== '日本語' && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 40));
        }
        assert.equal(await fieldValue(win, 'notes'), '日本語');
        await waitForState(win, s => s.texts.includes('たび'), 'Notes に次の読み');
        await win.clickRect((await win.rects())['todo/input']);
        await waitForState(win, s => s.texts.includes('そら'), '移動先の読み');
        assert.equal(await fieldValue(win, 'todo'), '');
      })()]);
      assert.equal(await fieldValue(win, 'todo'), 'そら');
      assert.equal(await fieldValue(win, 'notes'), '日本語');
      const file = path.join(tmp, 'wayland-ime.png');
      await win.capture(file);
      assert.ok(statSync(file).size > 20000);
      console.log(`     SDL3 ${win.ready.driver}, ${win.ready.adapter}`);
    } finally {
      typing.abort();
      await win.stop();
    }
  });
  process.exit(failures ? 1 : 0);
}

let host = await startHost(['--fresh']);

await step('起動: 描画プロセスが wgpu-native で準備でき、shell の窓とホストのパネルを 1 回のインスタンス描画で描く', async () => {
  assert.match(String(host.ready.adapter), /Vulkan|Metal|Dx12|Gl/);
  const s = await host.state();
  assert.deepEqual(s.windows.map((w) => w.id), ['todo', 'settings', 'notes']);
  for (const t of ['やること', '設定', 'メモ', 'システム (ホストの UI)']) assert.ok(s.texts.includes(t), t);
  assert.ok(s.instances > 200, `インスタンス ${s.instances}`);
  if (shots) await host.capture(path.join(shotsDir, 'native-start.png'));
});

await step('ホストの窓一覧で最小化・復帰・最大化し、キーボードで別の窓に戻れる', async () => {
  await host.press('show:notes');
  await host.press('min:notes');
  assert.notEqual((await host.state()).focused, 'notes');
  await host.press('show:notes');
  assert.equal((await host.state()).focused, 'notes');
  await host.press('zoom:notes');
  assert.ok((await host.state()).buttons.some(b => b.action === 'zoom:notes' && b.label === '元の大きさ'));
  await host.cmd({ t: 'key', code: 'Backquote', key: '`', alt: true, shift: false });
  assert.equal((await host.state()).focused, 'todo');
});

await step('窓をドラッグして重ね、角でリサイズし、上端で最大化・復帰して自動整列に戻す', async () => {
  const { size, windowRects: { todo, notes } } = await host.state();
  const drag = async (x: number, y: number, dx: number, dy: number) => {
    await host.cmd({ t: 'down', x, y, clicks: 1 });
    await host.cmd({ t: 'move', x: x + dx, y: y + dy });
    await host.cmd({ t: 'up' });
  };
  await drag(todo.x + 28, todo.y + 15, 100, 0);
  assert.deepEqual((await host.state()).windowRects.todo, todo);
  await host.click(todo.x + 16, todo.y + 15);
  await waitForState(host, s => s.buttons.some(b => b.action === 'floating:todo' && b.label === '固定する'), 'タイトルバーの鍵で固定を解除');
  await drag(todo.x + 28, todo.y + 15, 100, 0);
  const moved = (await host.state()).windowRects.todo;
  assert.equal(Math.round(moved.x - todo.x), 100);
  assert.deepEqual((await host.state()).windowRects.notes, notes);
  await drag(moved.x + moved.w - 2, moved.y + moved.h - 2, -50, -65);
  const resized = (await host.state()).windowRects.todo;
  assert.equal(Math.round(moved.w - resized.w), 50);
  assert.equal(Math.round(moved.h - resized.h), 65);
  const centerX = (size.w - PANEL_W) / 2;
  await drag(resized.x + 28, resized.y + 15, centerX - (resized.x + 28), -resized.y - 13);
  await waitForState(host, s => s.windowRects.todo?.w > 1100, '上端へ運ぶと最大化');
  const top = (await host.state()).windowRects.todo;
  await drag(top.x + top.w / 2, top.y + 15, 0, 150);
  const restored = (await host.state()).windowRects.todo;
  assert.equal(Math.round(restored.w), Math.round(resized.w));
  assert.equal(Math.round(restored.h), Math.round(resized.h));
  assert.ok(restored.y > top.y + 130);
  await host.press('equalize');
  await waitForState(host, s => Math.abs(s.windowRects.todo.x - todo.x) < 1, '自動整列で元の位置に戻る');
});

await step('ポインタ: Todo のチェックを押すと、意味的な操作になり、保存はファイル (KeyValue) に書かれる', async () => {
  const r = await host.rects();
  await host.clickRect(r['todo/i1']);
  const tree = (await host.cmd({ t: 'tree', app: 'todo' })) as { tree: { nodes: { id: string; checked?: boolean }[] }[] };
  assert.equal(tree.tree[0].nodes.find((n) => n.id === 'i1')!.checked, true);
  assert.match(JSON.parse(readFileSync(kvFile, 'utf8'))['app.todo.items'], /"done":true/);
});

await step('文字入力: 入力欄を押すと IME が有効になり、変換中の文字は木に入れず、確定した文字だけが入る。追加で項目が増える', async () => {
  const r = await host.rects();
  await host.clickRect(r['todo/input']);
  assert.equal((await host.state()).ime, 'ime-enable');
  await host.cmd({ t: 'preedit', text: 'たまご' });
  const value = async () => ((await host.cmd({ t: 'tree', app: 'todo' })) as { tree: { nodes: { id: string; value?: string }[] }[] }).tree[0].nodes.find((n) => n.id === 'input')!.value;
  assert.equal(await value(), '', '変換中は木に入れない');
  assert.ok((await host.state()).texts.includes('たまご'), '変換中の文字は描く');
  await host.cmd({ t: 'text', text: '卵を買う' });
  assert.equal(await value(), '卵を買う');
  await host.clickRect((await host.rects())['todo/add']);
  const s = await host.state();
  assert.ok(s.texts.includes('卵を買う'));
  assert.match(JSON.parse(readFileSync(kvFile, 'utf8'))['app.todo.items'], /卵を買う/);
});

await step('入力欄・キャレットを移した後に届く OS の確定を捨てる', async () => {
  const rects = await host.rects();
  for (const destination of ['todo', 'notes']) {
    await host.clickRect(rects['notes/input']);
    await host.state();
    await host.cmd({ t: 'preedit', text: 'たび' });
    await host.clickRect(rects[destination + '/input']);
    await host.state();
    // Some native IMEs finish a reset with an empty preedit followed by a commit.
    await host.cmd({ t: 'preedit', text: '' });
    await host.cmd({ t: 'text', text: '旅' });
    assert.equal(await fieldValue(host, destination), '');
  }
  await host.cmd({ t: 'preedit', text: 'そら' });
  await host.cmd({ t: 'text', text: '空' });
  assert.equal(await fieldValue(host, 'notes'), '空');
});

await step('キー: Alt+2 で agent のワークスペース (作業場と札)、Alt+1 で戻る', async () => {
  await host.cmd({ t: 'key', code: 'Digit2', key: '', alt: true, shift: false });
  let s = await host.state();
  assert.equal(s.workspace, 2);
  assert.ok(s.texts.includes('agent の作業場') && s.texts.includes('agent のワークスペース'));
  await host.cmd({ t: 'key', code: 'Digit1', key: '', alt: true, shift: false });
  s = await host.state();
  assert.equal(s.workspace, 1);
});

await step('許可の要求はホストのパネルに出る。キーボード (F6 → Tab → Enter) で許可すると、通知が Canvas の上に出る', async () => {
  // 残りを完了にすると Todo が通知を出そうとする (初めては許可の要求)
  const r = await host.rects();
  await host.clickRect(r['todo/i3']);
  const tree = (await host.cmd({ t: 'tree', app: 'todo' })) as { tree: { nodes: { id: string; role: string }[] }[] };
  const added = tree.tree[0].nodes.find((n) => n.role === 'checkbox' && !['i1', 'i2', 'i3'].includes(n.id))!;
  await host.clickRect((await host.rects())[`todo/${added.id}`]);
  let s = await host.state();
  assert.ok(s.prompts.some((p) => p.status === 'pending'));
  assert.ok(s.buttons.some((b) => b.label === '許可'));
  await host.cmd({ t: 'key', code: 'F6', key: 'F6', alt: false, shift: false });
  s = await host.state();
  assert.equal(s.panelFocus, 'ws:1', '最初のボタン');
  const allow = s.buttons.find((b) => b.label === '許可')!.action;
  for (let i = 0; i < 10 && (await host.state()).panelFocus !== allow; i++) await host.cmd({ t: 'key', code: 'Tab', key: 'Tab', alt: false, shift: false });
  assert.equal((await host.state()).panelFocus, allow);
  await host.cmd({ t: 'key', code: 'Enter', key: 'Enter', alt: false, shift: false });
  s = await host.state();
  assert.ok(s.prompts.every((p) => p.status !== 'pending'));
  // 許可のあとで、もう一度すべて完了にする
  await host.cmd({ t: 'key', code: 'Escape', key: 'Escape', alt: false, shift: false });
  await host.clickRect((await host.rects())[`todo/${added.id}`]);
  await host.clickRect((await host.rects())[`todo/${added.id}`]);
  s = await host.state();
  assert.ok(s.texts.includes('Todo からの通知'), 'shell が描いた通知');
  if (shots) await host.capture(path.join(shotsDir, 'native-notice.png'));
});

await step('再起動: ファイルからセッションと保存領域が戻る', async () => {
  await host.stop();
  host = await startHost();
  const s = await host.state();
  assert.deepEqual(s.windows.map((w) => w.id), ['todo', 'settings', 'notes']);
  assert.ok(s.texts.includes('卵を買う'));
});

await step('ダークテーマ: 同じ画面を THEMES.dark の色で描く', async () => {
  await host.stop();
  host = await startHost(['--theme', 'dark']);
  const s = await host.state();
  assert.ok(s.texts.includes('ダーク・1x'));
  const file = path.join(shots ? shotsDir : tmp, 'native-dark.png');
  await host.capture(file);
  assert.ok(statSync(file).size > 20000);
});

await step('パッケージ: WIT のコンポーネントを worker_threads で動かす。保存はファイルに残り、応答しないコンポーネントは期限で止めて再起動できる', async () => {
  await host.stop();
  const pkgKv = path.join(tmp, 'packages.json');
  const pkg = (id: string) => path.join(root, 'www', 'packages', id, 'app.json');
  host = await startHost(['--fresh', '--package', pkg('todo-rs'), '--package', pkg('spin-rs')], pkgKv);
  await host.cmd({ t: 'close', app: 'settings' });
  await host.cmd({ t: 'close', app: 'notes' });
  assert.match(JSON.stringify(await host.cmd({ t: 'launch', app: 'todo-rs' })), /"result":""/);
  const tree = async (app: string) => ((await host.cmd({ t: 'tree', app })) as { tree: { nodes: { id: string; label?: string; checked?: boolean }[] }[] }).tree[0]?.nodes ?? [];
  const until = async (f: () => Promise<boolean>, what: string, ms = 8000) => {
    for (let t = 0; t < ms; t += 100) {
      if (await f()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${what} にならない`);
  };
  await until(async () => !!(await host.rects())['todo-rs/i1'], 'todo-rs の i1');
  await host.clickRect((await host.rects())['todo-rs/i1']);
  await until(async () => (await tree('todo-rs')).find((n) => n.id === 'i1')?.checked === true, 'i1 が完了');
  await until(async () => /i1/.test(JSON.parse(readFileSync(pkgKv, 'utf8'))['app.todo-rs.items'] ?? ''), '保存がファイルに残る');
  if (shots) await host.capture(path.join(shotsDir, 'native-package.png'));

  assert.match(JSON.stringify(await host.cmd({ t: 'launch', app: 'spin-rs' })), /"result":""/);
  await until(async () => !!(await host.rects())['spin-rs/spin'], 'spin-rs の「固まる」');
  await host.clickRect((await host.rects())['spin-rs/spin']);
  // コンポーネントが止まっている間も、ホストは答える
  const t0 = performance.now();
  await host.state();
  assert.ok(performance.now() - t0 < 1000, 'ホストは固まらない');
  await until(async () => /応答しない/.test((await tree('spin-rs')).find((n) => n.id === 'root')?.label ?? ''), '応答しない');
  await host.clickRect((await host.rects())['spin-rs/x-restart']);
  await until(async () => (await tree('spin-rs')).find((n) => n.id === 'count')?.label === '数える (0)', '再起動');
  await host.stop();
  // 入れたパッケージは次の起動でも読む (--package なしで)
  host = await startHost([], pkgKv);
  assert.ok((await host.state()).windows.some((w) => w.id === 'todo-rs'), 'パッケージの窓も復元する');
});

await step('ホストのシェル: --pty では擬似端末の helper を直接起こす (WebSocket の橋は使わない)。許可はパネルで答える', async () => {
  await host.stop();
  host = await startHost(['--pty']);
  assert.match(JSON.stringify(await host.cmd({ t: 'launch', app: 'terminal' })), /"result":""/);
  // libghostty-vt の wasm を読み終えると、「ホストのシェルにつなぐ」が出る
  const rectOf = async (key: string) => {
    for (let i = 0; i < 50; i++) {
      const r = (await host.rects())[key];
      if (r) return r;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error(`${key} が出ない: ${Object.keys(await host.rects()).filter((k) => k.startsWith('terminal')).join(', ')} / ${JSON.stringify((await host.state()).windows)}`);
  };
  await host.clickRect(await rectOf('terminal/host'));
  let s = await host.state();
  const allow = s.buttons.find((b) => b.label === '許可')!;
  assert.ok(allow, 'terminal.pty の許可の要求');
  await host.press(allow.action);
  await rectOf('terminal/ctrlc'); // 許可されると、端末がそのまま本物のシェルにつなぐ
  const screen = async () => ((await host.cmd({ t: 'tree', app: 'terminal' })) as { tree: { nodes: { id: string; value?: string }[] }[] }).tree[0].nodes.find((n) => n.id === 'screen')!.value ?? '';
  for (let i = 0; i < 50 && !/\$ ?$/m.test(await screen()); i++) await new Promise((r) => setTimeout(r, 100));
  await host.clickRect((await host.rects())['terminal/input']);
  await host.cmd({ t: 'text', text: 'echo $((6*7))' });
  await host.cmd({ t: 'key', code: 'Enter', key: 'Enter', alt: false, shift: false });
  for (let i = 0; i < 50 && !/^42$/m.test(await screen()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(await screen(), /^42$/m, await screen());
  s = await host.state();
  if (shots) await host.capture(path.join(shotsDir, 'native-terminal.png'));
});

await step('パネル: 出たばかりのボタンは押せない (入れ替わった直後の押し間違い・誘導を防ぐ)。0.5 秒たつと押せる', async () => {
  const p = (await host.cmd({ t: 'propose', intent: 'コンパクト表示', steps: [{ app: 'settings', target: 'compact', action: 'click' }] })) as { result: { ok: boolean; proposal: { id: string } } };
  assert.ok(p.result.ok, JSON.stringify(p.result));
  const id = p.result.proposal.id;
  const b = (await host.state()).buttons.find((b) => b.action === `prop:${id}:1`)!;
  await host.clickRect(b.rect); // すぐに押す
  assert.equal((await host.state()).proposals.find((x) => x.id === id)!.status, 'pending', '押しても実行されない');
  await host.press(`prop:${id}:0`);
  assert.equal((await host.state()).proposals.find((x) => x.id === id)!.status, 'rejected');
});

await step('守り: 読めない命令には error を返して動き続ける。同じ保存先を 2 つのホストでは開かない。狭すぎる大きさは断る', async () => {
  host.p.stdin.write('{壊れた行\nnull\n');
  assert.ok((await host.state()).windows.length > 0, 'ホストは動いている');
  const second = spawn(executable, [...hostArgs, '--headless', '1500x860', '--kv', kvFile], { env });
  let err = '';
  second.stderr.on('data', (d) => (err += String(d)));
  assert.equal(await new Promise((r) => second.on('exit', r)), 1);
  assert.match(err, /別のホスト/);
  const narrow = spawn(executable, [...hostArgs, '--headless', '500x400', '--kv', path.join(tmp, 'other.json')], { env });
  assert.equal(await new Promise((r) => narrow.on('exit', r)), 2);
});

await step('アプリどうしの依頼: Terminal の cal add がパネルに「アプリの依頼」として出て、人が「実行する」と Calendar に書かれる', async () => {
  await host.stop();
  host = await startHost(['--fresh'], path.join(tmp, 'intent.json'));
  await host.cmd({ t: 'launch', app: 'terminal' });
  for (let i = 0; i < 50 && !(await host.rects())['terminal/input']; i++) await new Promise((r) => setTimeout(r, 100));
  const screen = async () => ((await host.cmd({ t: 'tree', app: 'terminal' })) as { tree: { nodes: { id: string; value?: string }[] }[] }).tree[0].nodes.find((n) => n.id === 'screen')!.value ?? '';
  for (let i = 0; i < 50 && !/libghostty-vt/.test(await screen()); i++) await new Promise((r) => setTimeout(r, 100));
  await host.clickRect((await host.rects())['terminal/input']);
  await host.cmd({ t: 'text', text: 'cal add 2026-12-24 忘年会' });
  await host.cmd({ t: 'key', code: 'Enter', key: 'Enter', alt: false, shift: false });
  const s = await host.state();
  // パネルは幅で折り返すので、つなげて見る
  assert.ok(s.texts.join('').includes('2026-12-24 に予定「忘年会」を追加する'), `パネルに受ける側の説明: ${s.texts.join('|')}`);
  const action = s.buttons.find((b) => b.action.startsWith('intent:') && b.action.endsWith(':1'))!.action;
  if (shots) await host.capture(path.join(shotsDir, 'native-intent.png'));
  await host.press(action);
  for (let i = 0; i < 30 && !/カレンダーに追加した/.test(await screen()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(await screen(), /カレンダーに追加した: 2026-12-24 忘年会/);
  assert.deepEqual(JSON.parse(JSON.parse(readFileSync(path.join(tmp, 'intent.json'), 'utf8'))['app.calendar.events']), { '2026-12-24': ['忘年会'] });
});

// ---- MCP: AI のクライアント → MCP サーバ → ネイティブのホスト。承認はホストのパネル (人) ----
await host.stop();
const client = await startNativeMcp();
const { call } = client;
host = await startHost(['--fresh', '--mcp', client.url]);

await step('MCP: AI はネイティブのホストの画面を読み、提案はホストのパネルで人が承認する', async () => {
  for (let i = 0; i < 50 && (await call('list_apps')).isError; i++) await new Promise((r) => setTimeout(r, 100));
  const apps = await call('list_apps');
  assert.equal(apps.isError, false, apps.text);
  assert.deepEqual((apps.value.shown as { app: string }[]).map((a) => a.app), ['todo', 'settings', 'notes']);
  const p = await call('propose', { intent: 'コンパクト表示にする', steps: [{ app: 'settings', target: 'compact', action: 'click' }] });
  const id = (p.value as { id: string }).id;
  const s = await host.state();
  assert.ok(s.texts.includes(`AI の提案 ${id}`), 'パネルに提案が出る');
  assert.ok(s.texts.includes('MCP: 接続中'));
  if (shots) await host.capture(path.join(shotsDir, 'native-proposal.png'));
  await host.press(`prop:${id}:1`);
  const done = await call('wait_proposal', { id, timeout_s: 5 });
  assert.equal(done.value.status, 'done');
});

await step('MCP: agent のワークスペースでは承認なしで動かし、持ち込みはパネルで人が承認する', async () => {
  const l = await call('workspace_launch', { app: 'notes' });
  assert.equal(l.isError, false, l.text);
  const m = await call('propose_merge', { intent: 'メモを足す' });
  assert.equal(m.isError, true, '変更が無いうちは持ち込めない');
  // notes は人の側で開いているので、agent の側は別の窓 (notes-2)。保存は重ねた層に書く
  const notes = (l.value as unknown as { windows: { id: string }[] }).windows.at(-1)!.id;
  assert.notEqual(notes, 'notes');
  assert.equal((await call('workspace_act', { app: notes, target: 'input', action: 'setValue', data: 'agent のメモ' })).isError, false);
  assert.equal((await call('workspace_act', { app: notes, target: 'save', action: 'click' })).isError, false);
  const longNote = '作業記録。'.repeat(300) + '確認済み';
  assert.equal((await call('workspace_act', { app: notes, target: 'input', action: 'setValue', data: longNote })).isError, false);
  assert.equal((await call('workspace_act', { app: notes, target: 'save', action: 'click' })).isError, false);
  const pm = await call('propose_merge', { intent: 'メモを足す' });
  assert.equal(pm.isError, false, pm.text);
  const mid = (pm.value as { id: string }).id;
  const s = await host.state();
  assert.ok(s.buttons.some((b) => b.action === `merge:${mid}:1`), 'パネルに持ち込みの提案');
  assert.ok(s.texts.includes('変更前　（未設定）'));
  assert.ok(s.texts.some((line) => line.startsWith('変更後　')));
  assert.ok(!s.texts.join('').includes('確認済み'));
  const key = (code: string) => host.cmd({ t: 'key', code, key: code, shift: false, alt: false });
  await key('F6');
  await key('PageDown');
  const page = await host.state();
  assert.ok(page.panelScroll > 0);
  assert.equal(page.panelFocus, 'ws:1', '変更を読んでいる間もボタンのフォーカスを保つ');
  await key('PageUp');
  assert.equal((await host.state()).panelScroll, 0);
  await key('Tab');
  await key('Tab');
  const reviewed = await host.state();
  assert.equal(reviewed.panelFocus, `merge:${mid}:1`);
  assert.ok(reviewed.texts.join('').includes('確認済み'), '承認ボタンの直前で変更の末尾を読める');
  await host.press(`merge:${mid}:1`);
  const w = await call('wait_merge', { id: mid, timeout_s: 5 });
  assert.equal(w.value.status, 'applied');
  assert.ok((await host.state()).texts.join('').includes(`持ち込み ${mid} を反映しました（1 件）`));
  assert.ok((await host.state()).texts.includes('agent のメモ'), '人のワークスペースの Notes に出る');
});

try {
  await host.stop();
} finally {
  await client.close();
}
if (process.argv.includes('--macos-window')) await step('macOS SDL3 の窓で Metal 描画と azooKey の変換結果を確認する', async () => {
  const win = await startHost(['--fresh', '--ime', 'azookey'], path.join(tmp, 'mac-ime.json'), true);
  try {
    assert.match(String(win.ready.adapter), /Metal/);
    await win.clickRect((await win.rects())['notes/input']);
    const key = (code: string, key: string) => win.cmd({ t: 'key', code, key, alt: false, shift: false });
    for (const c of 'nihongo') await key('Key' + c.toUpperCase(), c);
    await key('Space', ' ');
    const s = await win.state();
    assert.ok(s.instances > 200);
    assert.ok(s.texts.some(t => t.match(/^\d+  日本語$/)));
    const file = path.join(tmp, 'mac-ime.png');
    await win.capture(file);
    assert.ok(statSync(file).size > 20000);
    await key('Enter', 'Enter');
    const node = await win.cmd({ t: 'tree', app: 'notes' }) as { tree: { nodes: { id: string; value?: string }[] }[] };
    assert.equal(node.tree[0].nodes.find(n => n.id === 'input')?.value, '日本語');
    console.log(`     ${win.ready.adapter}, SDL3 ${win.ready.w}×${win.ready.h} @${win.ready.scale}x`);
  } finally {
    await win.stop();
  }
});
if (process.argv.includes('--macos-keyboard')) {
  const driver = process.env.MADOBE_MAC_INPUT_DRIVER;
  assert.ok(driver, 'MADOBE_MAC_INPUT_DRIVER に macos-input のパスを指定する');
  const input = (...args: string[]) => execFileSync(driver, args, { encoding: 'utf8', timeout: 10000 }).trim();
  const romaji = 'com.apple.inputmethod.Kotoeri.RomajiTyping';
  const japanese = romaji + '.Japanese';
  const original = input('current');
  const enabledHere: string[] = [];
  try {
    // The Japanese mode may report enabled while its parent input method is disabled.
    for (const id of [romaji, japanese]) {
      if (input('enabled', id) === 'true') continue;
      input('enable', id);
      enabledHere.push(id);
    }
    input('select', japanese);
    for (const backend of ['system', 'azookey']) await step(`macOS のキー入力から ${backend} で「日本語」を確定する`, async () => {
      const win = await startHost(['--fresh', '--ime', backend], path.join(tmp, 'mac-keys-' + backend + '.json'), true);
      try {
        const pid = execFileSync('pgrep', ['-P', String(win.p.pid), '-x', 'renderer'], { encoding: 'utf8' }).trim();
        assert.match(pid, /^\d+$/);
        await win.clickRect((await win.rects())['notes/input']);
        await waitForState(win, s => s.ime === 'ime-enable', 'Notes にフォーカス');
        input('select', japanese);
        assert.equal(input('current'), japanese);
        const keys = (...codes: string[]) => input('keys', pid, ...codes);
        if (backend === 'system') {
          keys('104'); // JIS Kana selects Hiragana for the active Cocoa input context.
          await new Promise(r => setTimeout(r, 900));
        }
        keys('45', '34', '4', '31', '45', '5', '31'); // nihongo
        await waitForState(win, s => s.texts.includes('にほんご') || s.texts.includes('日本語'), '未確定の読み');
        assert.equal(await fieldValue(win, 'notes'), '');
        // With macOS live conversion the marked text can already be in kanji.
        if (backend === 'azookey' || !(await win.state()).texts.includes('日本語')) keys('49'); // Space
        await waitForState(win, s => s.texts.includes('日本語'), '「日本語」へ変換');
        assert.equal(await fieldValue(win, 'notes'), '');
        keys('36'); // Return
        if (backend === 'system') {
          // When manual conversion opened a candidate panel, Return may first close it.
          await new Promise(r => setTimeout(r, 700));
          if (await fieldValue(win, 'notes') === '' && (await win.state()).texts.includes('日本語')) keys('36');
        }
        const deadline = Date.now() + 7000;
        while (await fieldValue(win, 'notes') !== '日本語' && Date.now() < deadline)
          await new Promise(r => setTimeout(r, 50));
        assert.equal(await fieldValue(win, 'notes'), '日本語');
      } finally {
        await win.stop();
      }
    });
  } finally {
    try { input('select', original); } finally {
      for (const id of enabledHere.reverse()) input('disable', id);
    }
  }
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
