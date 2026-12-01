// ネイティブのホストを本物の窓で確かめる: Xvfb (X11) の上に SDL3 の窓を開き、wgpu-native の表面に描く。
// 入力は xdotool で X11 のマウス・キーボードとして入れる (SDL3 のイベント → 描画プロセスの JSON → ホストの shell)。
// 画面は ImageMagick の import で X のルート窓から取り、表示された画素を確かめる。
// 使い方: native/build.sh のあとで  node e2e/native-window.ts [--shots]   (Xvfb・xdotool・ImageMagick が要る)
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { THEMES } from '../src/theme.ts';
import type { ImeUpdate } from '../native/azookey.ts';

const root = path.join(import.meta.dirname, '..');
const shots = process.argv.includes('--shots');
const azookey = process.argv.includes('--azookey');
const mozc = process.argv.includes('--mozc');
if (mozc && !process.env.MADOBE_TEST_IBUS) {
  const result = spawnSync('dbus-run-session', ['--', process.execPath, import.meta.filename, '--mozc'], {
    stdio: 'inherit', env: { ...process.env, MADOBE_TEST_IBUS: '1' },
  });
  process.exit(result.status ?? 1);
}
const tmp = mkdtempSync(path.join(tmpdir(), 'native-win-'));
const env: NodeJS.ProcessEnv = { ...process.env, VK_ICD_FILENAMES: process.env.VK_ICD_FILENAMES ?? '/opt/lavapipe/lvp_icd.json', SDL_VIDEO_DRIVER: 'x11' };
// An explicit private display also works when WSLg mounts /tmp/.X11-unix read-only.
const xvfb = spawn('Xvfb', [`:${100 + process.pid}`, '-displayfd', '1', '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'pipe', 'inherit'] });
env.DISPLAY = await new Promise<string>((resolve, reject) => {
  xvfb.once('error', reject);
  xvfb.once('exit', code => reject(new Error(`Xvfb exited (${code})`)));
  createInterface({ input: xvfb.stdout }).once('line', number => resolve(':' + number.trim()));
});
process.once('exit', () => xvfb.kill());
if (mozc) {
  // Keep the engine, its preferences, and the user's desktop on separate buses.
  for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']) {
    env[name] = path.join(tmp, name);
    mkdirSync(env[name]!, { mode: 0o700 });
  }
  delete env.IBUS_ADDRESS;
  delete env.WAYLAND_DISPLAY;
  env.XDG_SESSION_TYPE = 'x11';
  env.GSETTINGS_BACKEND = 'memory';
  env.GDK_BACKEND = 'x11';
  env.XMODIFIERS = '@im=ibus';
  // Ubuntu 24.04 ships IBus 1.5.29-rc2. Its synchronous path drops the
  // HidePreeditText notification (ibus/ibus#2596); exercise its async path.
  env.IBUS_ENABLE_SYNC_MODE = '0';
  // D-Bus activated helpers must use the test X server and private profile, too.
  execFileSync('dbus-update-activation-environment', ['DISPLAY', 'XMODIFIERS', 'GDK_BACKEND', 'XDG_SESSION_TYPE',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'GSETTINGS_BACKEND'], { env });
  const config = path.join(env.XDG_CONFIG_HOME!, 'mozc');
  mkdirSync(config);
  writeFileSync(path.join(config, 'ibus_config.textproto'), [
    'engines { name: "mozc-jp" longname: "Mozc" layout: "default" rank: 80 }', 'active_on_launch: true', '',
  ].join('\n'));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const x = (...args: string[]) => execFileSync('xdotool', args, { env, encoding: 'utf8' }).trim();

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

const ibus = mozc ? spawn('ibus-daemon', ['--single', '--xim', '--cache=none', '--panel=disable', '--emoji-extension=disable'], { env, stdio: ['ignore', 'ignore', 'inherit'] }) : null;
if (ibus) {
  let available = false;
  for (let i = 0; i < 100; i++) {
    const xim = spawnSync('xprop', ['-root', 'XIM_SERVERS'], { env, encoding: 'utf8' });
    if (xim.stdout?.includes('@server=ibus') && spawnSync('ibus', ['list-engine'], { env, encoding: 'utf8' }).stdout?.includes('mozc-jp')) {
      available = true;
      break;
    }
    await sleep(100);
  }
  if (!available) {
    ibus.kill();
    xvfb.kill();
    throw new Error('IBus の XIM サーバーまたは mozc-jp が起動しなかった');
  }
}

const packaged = process.env.MADOBE_EXECUTABLE;
const host = spawn(packaged ?? process.execPath, [...(packaged ? [] : [path.join(root, 'native', 'host.ts')]), '--control', '--fresh', '--kv', path.join(tmp, 'kv.json'),
  ...(azookey ? ['--ime=azookey'] : [])], { env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
const stderr: string[] = [];
host.stderr.on('data', (d) => stderr.push(String(d)));
const replies = new Map<number, (v: Record<string, unknown>) => void>();
let readyResolve: (v: Record<string, unknown>) => void;
const ready = new Promise<Record<string, unknown>>((r) => (readyResolve = r));
createInterface({ input: host.stdout }).on('line', (l) => {
  const v = JSON.parse(l) as Record<string, unknown>;
  if (v.t === 'ready') readyResolve(v);
  if (typeof v.id === 'number') replies.get(v.id)?.(v);
});
let seq = 0;
const cmd = (c: Record<string, unknown>) =>
  new Promise<Record<string, unknown>>((ok, ng) => {
    const id = ++seq;
    const t = setTimeout(() => ng(new Error(`応答が無い ${JSON.stringify(c)}\n${stderr.join('')}`)), 20000);
    replies.set(id, (v) => {
      clearTimeout(t);
      ok(v);
    });
    host.stdin.write(`${JSON.stringify({ ...c, id })}\n`);
  });
const state = () => cmd({ t: 'state' }) as Promise<{ workspace: number; panelScroll: number; size: { w: number; h: number }; texts: string[]; ime: string;
  candidateRows: { label: string; rect: { x: number; y: number; w: number; h: number } }[];
  imeBackend: string; composition: ImeUpdate | null }>;
const rects = async () => ((await cmd({ t: 'rects' })) as { rects: Record<string, { x: number; y: number; w: number; h: number }> }).rects;
const tree = async (app: string) => ((await cmd({ t: 'tree', app })) as { tree: { nodes: { id: string; checked?: boolean; value?: string }[] }[] }).tree[0].nodes;
/** 入力が描画プロセス → ホストへ届き、描き終わるまで待つ */
const until = async (f: () => Promise<boolean>, what: string) => {
  for (let i = 0; i < 50; i++) {
    if (await f()) return;
    await sleep(100);
  }
  throw new Error(`${what} にならない`);
};
const screen = (file: string) => execFileSync('import', ['-window', 'root', file], { env });
const pixel = (file: string, px: number, py: number) => {
  const s = execFileSync('convert', [file, '-format', '%[fx:int(255*p{' + px + ',' + py + '}.r)],%[fx:int(255*p{' + px + ',' + py + '}.g)],%[fx:int(255*p{' + px + ',' + py + '}.b)]', 'info:'], { encoding: 'utf8' });
  return s.split(',').map(Number);
};
const near = (a: number[], hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  const b = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return a.every((v, i) => Math.abs(v - b[i]) <= 6);
};

let win = '';
let origin = { x: 0, y: 0 };
const at = (r: { x: number; y: number; w: number; h: number }) => [String(Math.round(origin.x + r.x + r.w / 2)), String(Math.round(origin.y + r.y + r.h / 2))];

await step('X11 の窓を開き、wgpu-native の表面に描く (Vulkan / lavapipe)', async () => {
  const r = await Promise.race([ready, sleep(30000).then(() => null)]);
  assert.ok(r, `ready が来ない\n${stderr.join('')}`);
  win = x('search', '--sync', '--name', 'AI-native desktop').split('\n')[0];
  const g = Object.fromEntries(x('getwindowgeometry', '--shell', win).split('\n').map((l) => l.split('=')));
  origin = { x: Number(g.X), y: Number(g.Y) };
  await state(); // 最初のフレームまで待つ
  await sleep(300);
  const file = path.join(shots ? path.join(root, 'screenshots') : tmp, 'native-window.png');
  screen(file);
  // 表示された画素: 追加ボタンの塗り (accent) と、パネルの地 (surface)
  const add = (await rects())['todo/add'];
  assert.ok(near(pixel(file, Math.round(origin.x + add.x + 4), Math.round(origin.y + add.y + add.h / 2)), THEMES.light.accent), `追加ボタンの色 ${pixel(file, Math.round(origin.x + add.x + 4), Math.round(origin.y + add.y + add.h / 2))}`);
  const s = await state();
  assert.ok(near(pixel(file, origin.x + s.size.w - 6, origin.y + s.size.h - 6), THEMES.light.surface), 'パネルの地');
});

await step('マウス: X11 のクリックが SDL3 → ホスト → shell の意味的な操作になる', async () => {
  const r = await rects();
  x('mousemove', ...at(r['todo/i1']), 'click', '1');
  await until(async () => (await tree('todo')).find((n) => n.id === 'i1')!.checked === true, 'i1 が完了');
});

if (azookey) await step('azooKey で「日本語」を選んで確定し、取消・フォーカス移動・英数入力を試す', async () => {
  const r = await rects();
  const value = async () => (await tree('notes')).find(n => n.id === 'input')?.value;
  x('mousemove', ...at(r['notes/input']), 'click', '1');
  assert.equal((await state()).imeBackend, 'azookey');
  x('type', '--delay', '5', 'nihongo');
  await until(async () => (await state()).composition?.preedit === 'にほんご', 'ローマ字の読み');
  assert.equal(await value(), '', '確定するまではアプリに渡さない');
  x('key', 'space');
  await until(async () => !!(await state()).composition?.candidates.includes('日本語'), '辞書の候補');
  const before = (await state()).composition!;
  assert.ok((await state()).texts.includes(`${before.candidates.indexOf('日本語') + 1}  日本語`));
  x('key', 'Down');
  await until(async () => (await state()).composition?.selected === 1, '次の候補');
  x('key', 'Escape');
  await until(async () => (await state()).composition?.preedit === 'にほんご', '読みへ戻る');
  x('key', 'space', String(before.candidates.indexOf('日本語') + 1));
  await until(async () => (await value()) === '日本語', '番号で確定');
  x('type', 'ka');
  x('key', 'BackSpace');
  await until(async () => (await state()).composition?.preedit === '', '未確定のかなを削除');
  x('type', 'kanana');
  x('key', 'Left', 'BackSpace');
  await until(async () => {
    const composition = (await state()).composition;
    return composition?.preedit === 'かな' && composition.cursor === 1;
  }, '未確定のまま読みの途中の「な」を削除');
  assert.equal(await value(), '日本語');
  x('key', 'Return');
  await until(async () => (await value()) === '日本語かな', '読みに挿入した余分な「な」を消して確定');
  x('key', 'Home', 'shift+Right', 'shift+Right', 'shift+Right');
  x('type', 'toukyou');
  await until(async () => (await state()).composition?.preedit === 'とうきょう', '選択範囲での未確定入力');
  assert.equal(await value(), '日本語かな');
  x('key', 'space');
  await until(async () => !!(await state()).composition?.candidates.includes('東京'), '東京の候補');
  const tokyo = (await state()).candidateRows.find(row => row.label === '東京');
  assert.ok(tokyo);
  x('mousemove', ...at(tokyo.rect), 'mousedown', '1', 'mousemove', ...at(r['todo/input']), 'mouseup', '1');
  assert.equal(await value(), '日本語かな', '候補の外でボタンを離せば確定しない');
  assert.ok((await state()).composition?.candidates.includes('東京'));
  x('mousemove', ...at(tokyo.rect), 'click', '1');
  await until(async () => (await value()) === '東京かな', '選んだ範囲のみ置換');
  x('type', 'gakkou');
  x('key', 'F7');
  await until(async () => (await value()) === '東京ガッコウかな', 'F7 でカタカナを挿入');
  x('type', 'de');
  x('key', 'F6');
  await until(async () => (await value()) === '東京ガッコウでかな', '未確定中の F6 はひらがなで確定');
  x('type', 'mi');
  x('mousemove', ...at(r['todo/input']), 'click', '1');
  x('key', 'Return');
  assert.equal(await value(), '東京ガッコウでかな', 'フォーカスを外した読みを破棄');
  x('key', 'alt+grave');
  await until(async () => (await state()).composition?.mode === 'latin', '英数モード');
  x('type', 'buy eggs!');
  const todo = async () => (await tree('todo')).find(n => n.id === 'input')?.value;
  await until(async () => (await todo()) === 'buy eggs!', '英数を直接入力');
  x('key', 'alt+grave');
  x('type', 'kouka');
  x('key', 'space', 'Next');
  await until(async () => (await state()).composition?.candidateOffset === 9, '同音語の次の候補ページ');
  const second = await state();
  assert.ok(second.texts.includes(`候補 10–18 / ${second.composition?.totalCandidates}`));
  const choice = second.candidateRows[1];
  x('mousemove', ...at(choice.rect), 'click', '1');
  await until(async () => (await todo()) === 'buy eggs!' + choice.label, '2 ページ目の候補をクリックして確定');
  x('key', 'Muhenkan');
  await until(async () => (await state()).composition?.mode === 'latin', 'JIS 無変換キーで英数へ');
  x('key', 'Henkan_Mode');
  x('type', 'nihongo');
  x('key', 'Henkan_Mode');
  await until(async () => !!(await state()).composition?.candidates.includes('日本語'), 'JIS 変換キーでかな漢字変換');
  x('key', 'Muhenkan');
  await until(async () => (await todo()) === 'buy eggs!' + choice.label + 'にほんご', '無変換なら読みのまま確定');
});
else if (mozc) await step('IBus の Mozc が未確定の読みと漢字候補を表示し、確定した日本語だけが Notes に入る', async () => {
  const r = await rects();
  const value = async () => (await tree('notes')).find(n => n.id === 'input')?.value;
  x('mousemove', ...at(r['notes/input']), 'click', '1');
  await until(async () => (await state()).ime === 'ime-enable', 'OS の IME を有効化');
  assert.equal((await state()).imeBackend, 'system');
  spawnSync('ibus', ['engine', 'mozc-jp'], { env });
  assert.equal(execFileSync('ibus', ['engine'], { env, encoding: 'utf8' }).trim(), 'mozc-jp');
  x('windowfocus', '--sync', win);
  x('type', '--delay', '55', 'nihongo');
  await until(async () => (await state()).texts.includes('にほんご'), 'Mozc の未確定の読み');
  assert.equal(await value(), '');
  x('key', 'space');
  await until(async () => (await state()).texts.includes('日本語'), 'Mozc の漢字候補');
  assert.equal(await value(), '');
  x('key', 'Return');
  await until(async () => (await value()) === '日本語', 'OS の IME が確定した日本語');
  x('type', '--delay', '55', 'kana');
  await until(async () => (await state()).texts.includes('かな'), '次の読み');
  x('key', 'Escape');
  await until(async () => !(await state()).texts.includes('かな'), '未確定の読みの取り消し');
  assert.equal(await value(), '日本語', '取り消した読みを保存しない');
});
else await step('キーボード: 入力欄を押すと SDL3 の文字入力が始まり、打った文字が入る', async () => {
  const r = await rects();
  x('mousemove', ...at(r['todo/input']), 'click', '1');
  await until(async () => (await state()).ime === 'ime-enable', 'IME が有効');
  x('type', '--delay', '30', 'buy eggs');
  await until(async () => (await tree('todo')).find((n) => n.id === 'input')!.value === 'buy eggs', '入力欄が buy eggs');
  x('mousemove', ...at(r['todo/add']), 'click', '1');
  await until(async () => (await state()).texts.includes('buy eggs'), '項目が増える');
});

if (azookey || mozc) await step('未確定の読みを別の入力欄に持ち込まず、その欄の文字だけを確定する', async () => {
  const r = await rects();
  const value = async (app: string) => (await tree(app)).find(n => n.id === 'input')?.value;
  x('mousemove', ...at(r['todo/input']), 'click', '1');
  x('key', 'ctrl+a', 'BackSpace');
  await until(async () => await value('todo') === '', '空の Todo 入力欄');
  x('mousemove', ...at(r['notes/input']), 'click', '1');
  if (azookey) x('key', 'Henkan_Mode');
  const original = await value('notes');
  x('type', '--delay', '55', 'tabi');
  await until(async () => (await state()).texts.includes('たび'), 'Notes の未確定の読み');
  x('mousemove', ...at(r['todo/input']), 'click', '1');
  x('type', '--delay', '55', 'sora');
  await until(async () => (await state()).texts.includes('そら'), 'Todo 自身の未確定の読み');
  assert.equal(await value('todo'), '');
  x('key', 'Return');
  await until(async () => await value('todo') === 'そら', '移動先に「そら」だけを確定');
  assert.equal(await value('notes'), original);
});

if (azookey || mozc) await step('端末では変換の Enter で入力を確定し、次の Enter でコマンドを送る', async () => {
  await cmd({ t: 'launch', app: 'terminal' });
  await until(async () => !!(await rects())['terminal/input'], '端末の入力欄');
  x('mousemove', ...at((await rects())['terminal/input']), 'click', '1');
  await until(async () => (await state()).ime === 'ime-enable', '端末の IME');
  if (azookey) x('key', 'Henkan_Mode');
  else assert.equal(execFileSync('ibus', ['engine'], { env, encoding: 'utf8' }).trim(), 'mozc-jp');
  const screen = async () => (await tree('terminal')).find(n => n.id === 'screen')?.value ?? '';
  const before = await screen();
  x('type', '--delay', '65', 'gakkou');
  await until(async () => (await state()).texts.includes('がっこう'), '未確定の読み');
  assert.equal(await screen(), before, '未確定の読みは端末に書かない');
  x('key', 'space');
  await until(async () => (await state()).texts.includes('学校'), '変換候補');
  x('key', 'Return');
  x('type', '--delay', '65', 'desu');
  await until(async () => (await state()).texts.includes('です'), '確定済みの「学校」に続けて入力');
  x('key', 'Return');
  await until(async () => (await state()).texts.includes('学校です'), '2 回の確定で入力欄に「学校です」');
  assert.equal(await screen(), before.trimEnd() + ' 学校です', '変換の Enter はプロンプトの行だけを編集する');
  x('key', 'Return');
  await until(async () => (await screen()).includes('学校です:'), '次の Enter で模擬シェルに「学校です」を送信');
});

await step('キー: Alt+2 / Alt+1 でワークスペースを切り替える (code で見るので配列に依らない)', async () => {
  x('key', 'alt+2');
  await until(async () => (await state()).workspace === 2, 'agent のワークスペース');
  x('key', 'alt+1');
  await until(async () => (await state()).workspace === 1, '人のワークスペース');
});

await step('パネルの長い説明を X11 の Page Down / Page Up で往復する', async () => {
  const { result } = await cmd({ t: 'propose', intent: 'コンパクト表示に変更。'.repeat(180), steps: [{ app: 'settings', target: 'compact', action: 'click' }] });
  assert.ok((result as { ok: boolean }).ok);
  x('key', 'F6', 'Next');
  await until(async () => (await state()).panelScroll > 0, 'パネルの次のページ');
  x('key', 'Prior');
  await until(async () => (await state()).panelScroll === 0, 'パネルの先頭');
  x('key', 'Escape');
});

await step('1 フレームの時間 (ホスト: shell.frame + 符号化 / 描画プロセス: 命令の解読 + GPU への提出と表示)', async () => {
  const host: number[] = [];
  const gpu: number[] = [];
  for (let i = 0; i < 20; i++) {
    x('mousemove', String(origin.x + 100 + i * 10), String(origin.y + 300)); // ホバーで描き直させる
    await sleep(60);
    const s = (await cmd({ t: 'state' })) as { hostMs: number; gpuMs: number; instances: number };
    host.push(s.hostMs);
    gpu.push(s.gpuMs);
  }
  const avg = (a: number[]) => (a.reduce((p, c) => p + c, 0) / a.length).toFixed(2);
  const s = (await cmd({ t: 'state' })) as { instances: number };
  console.log(`     ホスト: 平均 ${avg(host)}ms / 描画プロセス: 平均 ${avg(gpu)}ms (インスタンス ${s.instances} 個、lavapipe)`);
  assert.ok(Number(avg(host)) < 16);
});

await step('窓の大きさを変えると、ホストが新しい大きさで描き直す', async () => {
  x('windowsize', win, '1100', '700');
  await until(async () => {
    const s = await state();
    return s.size.w === 1100 && s.size.h === 700;
  }, '1100x700');
});

if (azookey) await step('変換プロセスの終了を表示し、次の打鍵から OS の入力を受け取る', async () => {
  const notes = (await rects())['notes/input'];
  x('mousemove', ...at(notes), 'click', '1');
  x('key', 'End', 'Henkan_Mode');
  const value = async () => (await tree('notes')).find(n => n.id === 'input')?.value;
  const before = await value();
  assert.equal(typeof before, 'string');
  x('type', 'tabi');
  await until(async () => (await state()).composition?.preedit === 'たび', '終了前の未確定の読み');
  const child = execFileSync('pgrep', ['-P', String(host.pid), '-x', 'madobe-ime'], { encoding: 'utf8' }).trim();
  assert.match(child, /^\d+$/);
  process.kill(Number(child), 'SIGTERM');
  await until(async () => (await state()).imeBackend === 'system', '打鍵前に OS の IME へ切り替え');
  assert.equal(await value(), before);
  assert.ok((await state()).texts.includes('OS の IME（azooKey が終了）'));
  x('type', 'x');
  await until(async () => await value() === before + 'x', '切り替え後の最初の文字');
});

// 窓の × (WM_DELETE_WINDOW) は窓のマネージャが送るので、窓のマネージャの無い Xvfb では試せない (xdotool windowclose は窓を壊すだけ)
await step('ホストを止める (Ctrl+C) と、描画プロセスに終わりを送り、両方が 0 で終わる', async () => {
  const exited = new Promise((r) => host.on('exit', r));
  host.kill('SIGINT');
  const code = await Promise.race([exited, sleep(5000).then(() => 'timeout')]);
  assert.equal(code, 0, stderr.join(''));
});

host.kill();
ibus?.kill();
xvfb.kill();
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
