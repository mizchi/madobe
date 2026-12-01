import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openAzookey } from '../azookey.ts';

const helper = fileURLToPath(new URL('./.build/release/madobe-ime', import.meta.url));

test('azooKey dictionary, candidate selection, composition lifetime and direct input', async t => {
  const ime = await openAzookey(helper);
  t.after(() => ime.close());
  let session = 1;
  const key = (s: string, shift = false) => ime.key(session, s, shift);
  const type = async (s: string) => {
    for (const c of s) assert.equal((await key(c)).commit, '');
  };
  await type('touky');
  assert.equal((await key('o')).preedit, 'とうきょ');
  assert.equal((await key('u')).preedit, 'とうきょう');
  const conversion = await key(' ');
  const index = conversion.candidates.indexOf('東京');
  assert.ok(index >= 0, 'the bundled dictionary must return 東京');
  assert.equal((await key('ArrowDown')).selected, 1);
  assert.equal((await key(' ', true)).selected, 0);
  const result = await key(String(index + 1));
  assert.equal(result.commit, '東京');
  assert.equal(result.preedit, '');
  assert.equal((await key('Enter')).handled, false);
  await type('nihongo');
  await key(' ');
  assert.equal((await key('Escape')).preedit, 'にほんご');
  assert.equal((await key('Backspace')).preedit, 'にほん');
  assert.equal((await key('Escape')).preedit, '');
  await type('hon');
  assert.equal((await key('Enter')).commit, 'ほん');
  await type('watashihagakuseidesu');
  const sentence = await key(' ');
  const clause = sentence.candidates.indexOf('私は');
  assert.ok(clause >= 0);
  const partial = await key(String(clause + 1));
  assert.equal(partial.commit, '私は');
  assert.equal(partial.preedit, 'がくせいです');
  const remainder = await key(' ');
  assert.ok(remainder.candidates.includes('学生です'));
  assert.equal((await key(String(remainder.candidates.indexOf('学生です') + 1))).commit, '学生です');
  await type('ka');
  session++;
  const next = await key('Enter');
  assert.equal(next.commit, '');
  assert.equal(next.preedit, '');
  assert.equal((await key('ToggleKana')).mode, 'latin');
  for (const c of 'Case 1!') {
    const direct = await key(c);
    assert.equal(direct.commit, c);
    assert.equal(direct.preedit, '');
  }
  assert.equal((await key('KanaMode')).mode, 'kana');
  await type('ka');
  assert.equal((await key('Alphanumeric')).commit, 'か');
});
