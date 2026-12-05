import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TextEditor } from '../src/text-edit.ts';
import { Shell } from '../src/shell.ts';
import { createNotesApp } from '../src/apps/notes.ts';
import { memoryStorage } from '../src/cache.ts';
import type { ActionName } from '../src/protocol.ts';

const actions: ActionName[] = ['setValue', 'replaceSelectedText'];
const measure = (s: string) => [...s].length * 10;

test('keyboard and pointer stop at graphemes, with P5 offsets in code points', () => {
  const edit = new TextEditor('Aか\u3099👩‍💻Z');
  assert.deepEqual(edit.boundaries, [0, 1, 3, 6, 7]);
  edit.move('left', false);
  edit.move('left', true);
  assert.deepEqual([edit.anchor, edit.cursor], [6, 3]);
  edit.move('right', false);
  assert.deepEqual([edit.anchor, edit.cursor], [6, 6]);
  assert.equal(edit.offsetAt(17, measure), 1);
  assert.equal(edit.offsetAt(24, measure), 3);
  assert.deepEqual(edit.replace('', actions, 'backward'), { action: 'setValue', data: 'Aか\u3099Z' });
  assert.deepEqual(edit.replace('', actions, 'backward'), { action: 'setValue', data: 'AZ' });
  edit.move('all', false);
  assert.deepEqual(edit.replace('卵', actions), { action: 'setValue', data: '卵' });
  assert.deepEqual(edit.replace('を', actions), { action: 'replaceSelectedText', data: 'を' });
});

test('a delayed component acknowledgement preserves newer input and an external edit resets the range', () => {
  const edit = new TextEditor('ab');
  edit.move('left', false);
  assert.equal(edit.replace('1', actions)?.data, 'a1b');
  assert.equal(edit.replace('2', actions)?.data, 'a12b');
  edit.receive('ab');
  edit.receive('a1b');
  assert.equal(edit.cursor, 3);
  assert.equal(edit.value, 'a12b');
  edit.receive('a12b');
  edit.receive('external');
  assert.deepEqual([edit.value, edit.anchor, edit.cursor], ['external', 8, 8]);
});

test('Notes keeps selected text until IME commit and anchors the candidate at the inline caret', () => {
  const shell = new Shell([createNotesApp()], measure, memoryStorage());
  shell.dispatch({ app: 'notes', target: 'input', action: 'focus', by: 'human' });
  shell.input({ t: 'ime-commit', text: '朝は雨です' });
  shell.input({ t: 'text-motion', motion: 'end', extend: false });
  for (let i = 0; i < 2; i++) shell.input({ t: 'text-motion', motion: 'left', extend: false });
  shell.input({ t: 'text-motion', motion: 'left', extend: true });
  const before = shell.frame(800, 600).ime;
  assert.ok(before.t === 'ime-enable');
  assert.deepEqual([before.cursor, before.anchor], [2, 3]);
  shell.input({ t: 'ime-preedit', text: 'はれ' });
  const during = shell.frame(800, 600);
  assert.ok(during.ime.t === 'ime-enable');
  const preedit = during.ops.find(op => op[0] === 'text' && op[1].str === 'はれ');
  assert.ok(preedit?.[0] === 'text');
  assert.equal(preedit[1].color, 'text');
  assert.equal(preedit[1].underline, true);
  assert.equal(during.ime.caret.x - before.caret.x, 20);
  assert.equal(shell.tree('notes').get('input')!.value, '朝は雨です');
  shell.input({ t: 'ime-preedit', text: 'はれ', cursor: 1 });
  const middle = shell.frame(800, 600);
  assert.ok(middle.ime.t === 'ime-enable');
  assert.equal(middle.ime.caret.x - before.caret.x, 10);
  assert.deepEqual(middle.ops.find(op => op[0] === 'text' && op[1].str === 'です'),
    during.ops.find(op => op[0] === 'text' && op[1].str === 'です'));
  shell.input({ t: 'ime-preedit', text: '' });
  assert.deepEqual(shell.frame(800, 600).ime, before);
  shell.input({ t: 'ime-commit', text: '晴れ' });
  assert.equal(shell.tree('notes').get('input')!.value, '朝は晴れです');
});
