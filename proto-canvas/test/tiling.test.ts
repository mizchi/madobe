import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnimatedRect, Spring, TILE_SPRING } from '../src/anim.ts';
import { createNotesApp } from '../src/apps/notes.ts';
import { createSettingsApp } from '../src/apps/settings.ts';
import { createTodoApp } from '../src/apps/todo.ts';
import { memoryStorage } from '../src/cache.ts';
import { Shell } from '../src/shell.ts';
import { applyDrop, computeRects, hitDrop, leaf, leaves, removeLeaf } from '../src/tiling.ts';
import type { TileNode } from '../src/tiling.ts';
import { resizeWindow } from '../src/window-placement.ts';

const area = { x: 0, y: 0, w: 1000, h: 600 };
const three: TileNode = { kind: 'split', dir: 'row', ratio: 0.5, a: leaf('a'), b: { kind: 'split', dir: 'column', ratio: 0.5, a: leaf('b'), b: leaf('c') } };

test('tiling: 葉を取り除くと兄弟が場所を引き継ぐ', () => {
  assert.deepEqual(removeLeaf(three, 'b'), { kind: 'split', dir: 'row', ratio: 0.5, a: leaf('a'), b: leaf('c') });
  assert.deepEqual(removeLeaf(leaf('a'), 'a'), null);
});

test('tiling: 別のペーンの右端に落とすと、そのペーンを左右に分割する', () => {
  const next = applyDrop(three, 'a', { kind: 'split', target: 'c', edge: 'right' })!;
  assert.deepEqual(next, { kind: 'split', dir: 'column', ratio: 0.5, a: leaf('b'), b: { kind: 'split', dir: 'row', ratio: 0.5, a: leaf('c'), b: leaf('a') } });
});

test('tiling: 全体の上端に落とすと、全体を上下に分けて上に置く', () => {
  const next = applyDrop(three, 'c', { kind: 'split', target: null, edge: 'top' })!;
  assert.equal(next.kind, 'split');
  assert.deepEqual(leaves(next), ['c', 'a', 'b']);
  assert.equal(next.kind === 'split' && next.dir, 'column');
});

test('tiling: 中央は入れ替え、自分自身へのドロップは無効', () => {
  assert.deepEqual(leaves(applyDrop(three, 'a', { kind: 'swap', target: 'c' })!), ['c', 'b', 'a']);
  assert.equal(applyDrop(three, 'a', { kind: 'swap', target: 'a' }), null);
  assert.equal(applyDrop(three, 'a', { kind: 'split', target: 'a', edge: 'left' }), null);
});

test('tiling: ポインタの位置で候補が決まる (外周の帯 > ペーンの端 > 中央)', () => {
  const { tiles } = computeRects(three, area, 8);
  const c = tiles.get('c')!;
  assert.deepEqual(hitDrop(three, area, 8, 'a', 5, 300)?.drop, { kind: 'split', target: null, edge: 'left' });
  assert.deepEqual(hitDrop(three, area, 8, 'a', c.x + c.w - 40, c.y + c.h / 2)?.drop, { kind: 'split', target: 'c', edge: 'right' });
  assert.deepEqual(hitDrop(three, area, 8, 'a', c.x + c.w / 2, c.y + c.h / 2)?.drop, { kind: 'swap', target: 'c' });
  const prev = hitDrop(three, area, 8, 'a', c.x + c.w / 2, c.y + c.h - 40)!;
  assert.deepEqual(prev.drop, { kind: 'split', target: 'c', edge: 'bottom' });
  assert.ok(Math.abs(prev.preview.h - (c.h - 8) / 2) < 1e-9, 'プレビューは対象の下半分');
  assert.equal(hitDrop(three, area, 8, 'a', 200, 300), null, '自分の上では何もしない');
});

test('anim: ばねは目標に収束し、臨界減衰なら行き過ぎない', () => {
  const s = new Spring(0, TILE_SPRING);
  s.target = 100;
  let max = 0;
  for (let i = 0; i < 120; i++) {
    s.step(1 / 60);
    max = Math.max(max, s.x);
  }
  assert.equal(s.x, 100);
  assert.ok(max <= 100.0001);
  const r = new AnimatedRect({ x: 0, y: 0, w: 10, h: 10 }, TILE_SPRING);
  r.target = { x: 50, y: 0, w: 10, h: 10 };
  assert.equal(r.step(1 / 60), false);
  assert.ok(r.value.x > 0 && r.value.x < 50, '途中の値');
});

const make = () => {
  const measure = (s: string, size: number) => [...s].length * size * 0.6;
  const shell = new Shell([createTodoApp(), createSettingsApp(), createNotesApp()], measure, memoryStorage());
  return shell;
};

test('shell: タイトルバーを掴んで別のペーンの端へ運ぶと分割し、アニメーションして収まる', () => {
  const shell = make();
  let t = 1000;
  let f = shell.frame(1200, 700, t);
  const todo = f.windows.find((w) => w.app === 'todo')!.tile;
  const notes = f.windows.find((w) => w.app === 'notes')!.tile;
  shell.pointerDown(todo.x + 60, todo.y + 12);
  shell.pointerMove(todo.x + 62, todo.y + 13);
  assert.equal(shell.windowDrag()!.active, false, '5px まではドラッグにしない');
  shell.pointerMove(notes.x + notes.w - 40, notes.y + notes.h / 2);
  const g = shell.windowDrag()!;
  assert.deepEqual(g.drop, { kind: 'split', target: 'notes', edge: 'right' });
  assert.equal(g.valid, true);
  f = shell.frame(1200, 700, (t += 16));
  assert.ok(f.animating, 'プレビューが動いている');
  assert.ok(f.ops.some((o) => o[0] === 'text' && o[1].str === '右に分割'));
  shell.pointerUp();
  f = shell.frame(1200, 700, (t += 16));
  assert.ok(f.animating, '分割後のタイルが動いている');
  for (let i = 0; i < 120 && f.animating; i++) f = shell.frame(1200, 700, (t += 16));
  assert.equal(f.animating, false);
  const after = Object.fromEntries(f.windows.map((w) => [w.app, w.tile]));
  assert.ok(after.todo.x > after.notes.x, 'todo は notes の右');
  assert.ok(Math.abs(after.todo.y - after.notes.y) < 1e-6);
  assert.ok(after.settings.w > 1000, 'settings は上の段を全幅で使う');
});

test('shell: 最小幅を下回る分割は赤く表示して受け付けない', () => {
  const shell = make();
  shell.animations = false;
  let f = shell.frame(480, 700, 0);
  const todo = f.windows.find((w) => w.app === 'todo')!;
  const settings = f.windows.find((w) => w.app === 'settings')!.tile;
  shell.pointerDown(todo.tile.x + 60, todo.tile.y + 12);
  shell.pointerMove(settings.x + settings.w - 40, settings.y + settings.h / 2);
  const g = shell.windowDrag()!;
  assert.equal(g.valid, false);
  assert.match(g.reason, /最小幅/);
  const before = JSON.stringify(shell.tiles);
  shell.pointerUp();
  f = shell.frame(480, 700, 16);
  assert.equal(JSON.stringify(shell.tiles), before, '木は変わらない');
});

test('shell: Escape でドラッグを取り消す', () => {
  const shell = make();
  const f = shell.frame(1200, 700, 0);
  const todo = f.windows.find((w) => w.app === 'todo')!.tile;
  const before = JSON.stringify(shell.tiles);
  shell.pointerDown(todo.x + 60, todo.y + 12);
  shell.pointerMove(1150, 650);
  shell.input({ t: 'key', key: 'Escape' });
  shell.pointerUp();
  assert.equal(JSON.stringify(shell.tiles), before);
});

test('shell: 左上のロックで窓ごとに移動とリサイズを切り替える', () => {
  const shell = make();
  shell.animations = false;
  shell.freePlacement = true;
  const tile = (app: string) => shell.frame(1200, 700).windows.find(w => w.app === app)!.tile;
  const drag = (x: number, y: number) => {
    shell.pointerDown(x, y);
    shell.pointerMove(x - 55, y + 90);
    shell.pointerUp();
  };
  const notes = tile('notes');
  const settings = tile('settings');
  drag(notes.x + 90, notes.y + 15);
  drag(notes.x + notes.w - 2, notes.y + 100);
  assert.deepEqual(tile('notes'), notes, '初期状態ではタイトルバーと角のドラッグで動かない');

  shell.pointerDown(notes.x + 16, notes.y + 15);
  shell.pointerUp();
  drag(notes.x + 90, notes.y + 15);
  const moved = tile('notes');
  assert.notDeepEqual(moved, notes);
  drag(settings.x + 88, settings.y + 15);
  assert.deepEqual(tile('settings'), settings, '隣の窓は固定のまま');

  shell.pointerDown(moved.x + 16, moved.y + 15);
  shell.pointerUp();
  drag(moved.x + 88, moved.y + 15);
  assert.deepEqual(tile('notes'), moved, 'もう一度押すと現在の位置で固定する');
});

test('shell: 上下に並ぶ下側の窓はタイトルバーを下に引くと通常の大きさで動く', () => {
  const shell = make();
  shell.animations = false;
  shell.freePlacement = true;
  shell.toggleFloating('notes');
  const tile = () => shell.frame(1200, 700).windows.find(w => w.app === 'notes')!.tile;
  const before = tile();
  const x = before.x + before.w / 2, y = before.y + 15;
  shell.pointerDown(x, y);
  shell.pointerMove(x, y + 2);
  assert.deepEqual(tile(), before);
  shell.pointerMove(x, y + 90);
  const during = tile();
  assert.equal(during.y, before.y + 90);
  assert.equal(during.x + during.w / 2, x);
  assert.ok(during.w < before.w && during.h < before.h);
  shell.pointerUp();
  assert.deepEqual(tile(), during);
});

test('shell: 上端の中央では最大化し、ペーンの中央ではそのペーンに収まる', () => {
  const shell = make();
  shell.animations = false;
  shell.freePlacement = true;
  shell.toggleFloating('todo');
  const frame = () => shell.frame(1200, 700);
  const initial = frame();
  const todo = initial.windows.find(w => w.app === 'todo')!.tile;
  const settings = initial.windows.find(w => w.app === 'settings')!.tile;
  const notes = initial.windows.find(w => w.app === 'notes')!.tile;
  const preview = () => frame().ops.find(op => op[0] === 'rect' && op[1].stroke === 'accent' && op[1].dash);
  const outline = (r: typeof todo) => ['rect', { ...r, radius: 10, stroke: 'accent', dash: true, lineWidth: 2 }];

  shell.pointerDown(todo.x + 60, todo.y + 15);
  shell.pointerMove(600, 2);
  assert.deepEqual(preview(), outline({ x: 8, y: 8, w: 1184, h: 684 }));
  shell.pointerMove(settings.x + settings.w / 2, 2);
  assert.deepEqual(preview(), outline(settings), 'ペーン上端の中央では全画面に広げない');
  shell.pointerMove(notes.x + notes.w / 2, notes.y + notes.h / 2);
  assert.deepEqual(preview(), outline(notes), '下段に向けたドラッグでも枠が出る');
  shell.pointerUp();
  assert.equal(shell.zoomed, null);
  assert.deepEqual(frame().windows.at(-1)?.tile, notes);
  assert.equal(frame().windows.at(-1)?.app, 'todo');
});

test('shell: 移動済みの窓は、空き領域に表示した枠へドロップで収まる', () => {
  const shell = make();
  shell.animations = false;
  shell.freePlacement = true;
  shell.toggleFloating('notes');
  const notes = { x: 580, y: 40, w: 300, h: 260 };
  const todo = { x: 8, y: 8, w: 400, h: 684 };
  const settings = { x: 8, y: 470, w: 1184, h: 222 };
  const vacancy = { x: 416, y: 8, w: 776, h: 454 };
  shell.placements = [
    { app: 'todo', rect: todo },
    { app: 'settings', rect: settings },
    { app: 'notes', rect: notes },
  ];
  const frame = () => shell.frame(1200, 700);
  const preview = (f: ReturnType<typeof frame>) => f.ops.find(op => op[0] === 'rect' && op[1].stroke === 'accent' && op[1].dash);
  const tile = (f: ReturnType<typeof frame>, app: string) => f.windows.find(w => w.app === app)?.tile;
  frame();
  shell.pointerDown(notes.x + 50, notes.y + 15);
  shell.pointerMove(1050, 160);
  assert.deepEqual(preview(frame()), ['rect', { ...vacancy, radius: 10, stroke: 'accent', dash: true, lineWidth: 2 }]);

  shell.pointerMove(300, 210);
  assert.equal(preview(frame()), undefined, '別の窓の上では枠が消える');
  shell.pointerMove(1050, 160);
  assert.ok(preview(frame()));
  shell.input({ t: 'key', key: 'Escape' });
  shell.pointerUp();
  let after = frame();
  assert.equal(preview(after), undefined);
  assert.deepEqual(tile(after, 'notes'), notes);

  shell.pointerDown(notes.x + 50, notes.y + 15);
  shell.pointerMove(1050, 160);
  const dragging = frame();
  assert.notDeepEqual(tile(dragging, 'notes'), vacancy, 'ぼかした枠だけを先に表示する');
  assert.ok(preview(dragging));
  shell.pointerUp();
  after = frame();
  assert.equal(preview(after), undefined);
  assert.deepEqual(tile(after, 'notes'), vacancy);
  assert.deepEqual(tile(after, 'todo'), todo);
  assert.deepEqual(tile(after, 'settings'), settings);
  assert.deepEqual(shell.getLayout().placements?.find(p => p.app === 'notes')?.rect, vacancy);

  const x = vacancy.x + vacancy.w / 2;
  shell.pointerDown(x, vacancy.y + 15);
  shell.pointerMove(x, vacancy.y + 140);
  const restored = { x: x - notes.w / 2, y: vacancy.y + 125, w: notes.w, h: notes.h };
  assert.deepEqual(tile(frame(), 'notes'), restored);
  assert.equal(preview(frame()), undefined, '引き離した直後に同じ空き領域へ再スナップしない');
  shell.pointerUp();
  assert.deepEqual(tile(frame(), 'notes'), restored);
});

test('shell: 角のリサイズは隣の窓と作業領域に吸着し、離すと自由に動く', () => {
  const shell = make();
  shell.animations = false;
  shell.freePlacement = true;
  shell.toggleFloating('notes');
  const notes = { x: 100, y: 160, w: 300, h: 260 };
  const todo = { x: 500, y: 135, w: 260, h: 430 };
  shell.placements = [
    { app: 'todo', rect: todo },
    { app: 'settings', rect: { x: 820, y: 40, w: 300, h: 260 } },
    { app: 'notes', rect: notes },
  ];
  const frame = () => shell.frame(1200, 700);
  const tile = (app: string) => frame().windows.find(w => w.app === app)?.tile;
  frame();
  shell.pointerDown(398, 418);
  shell.pointerMove(486, 686);
  const snapped = { ...notes, w: 392, h: 532 };
  assert.deepEqual(tile('notes'), snapped, '隣の窓の手前に 8px の間隔を残して、下端は作業領域に揃う');

  shell.pointerMove(460, 654);
  assert.deepEqual(tile('notes'), { ...notes, w: 362, h: 496 }, '吸着範囲を離れるとポインタに追従する');
  shell.pointerMove(486, 686);
  shell.pointerUp();
  assert.deepEqual(tile('notes'), snapped);
  assert.deepEqual(tile('todo'), todo);
  assert.deepEqual(shell.getLayout().placements?.find(p => p.app === 'notes')?.rect, snapped);
});

test('resize: 上下に並ぶ窓の端を揃え、最小幅は維持する', () => {
  const rect = { x: 100, y: 260, w: 300, h: 200 };
  const above = { x: 100, y: 52, w: 240, h: 200 };
  const minimum = { w: 240, h: 116 };
  assert.deepEqual(resizeWindow(rect, area, 'e', -54, 0, minimum, [above], 8), { ...rect, w: 240 });
  assert.deepEqual(resizeWindow(rect, area, 'e', -54, 0, minimum, [{ ...above, w: 235 }], 8), { ...rect, w: 246 });
});
