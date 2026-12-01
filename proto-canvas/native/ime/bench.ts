import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAzookey } from '../azookey.ts';

const helper = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('./.build/release/madobe-ime', import.meta.url));
const runs = Number(process.env.RUNS ?? 20);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('RUNS must be a positive integer');

async function sample() {
  const start = performance.now();
  const ime = await openAzookey(helper);
  try {
    const key = (value: string) => ime.key(0, value, false);
    assert.equal((await key('n')).preedit, 'n');
    const firstPreeditMs = performance.now() - start;
    async function convert(rest: string, expected: string) {
      for (const c of rest) await key(c);
      const pressed = performance.now();
      const { candidates } = await key(' ');
      const elapsed = performance.now() - pressed;
      const index = candidates.indexOf(expected);
      assert.ok(index >= 0);
      assert.equal((await key(String(index + 1))).commit, expected);
      return elapsed;
    }
    const firstConversionMs = await convert('ihongo', '日本語');
    const nextConversionMs = await convert('toukyou', '東京');
    return { firstPreeditMs, firstConversionMs, nextConversionMs };
  } finally {
    ime.close();
  }
}

const samples: Awaited<ReturnType<typeof sample>>[] = [];
for (let i = 0; i < runs; i++) samples.push(await sample());
const summary = Object.fromEntries((['firstPreeditMs', 'firstConversionMs', 'nextConversionMs'] as const).map(key => {
  const sorted = samples.map(s => s[key]).sort((a, b) => a - b);
  const median = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
  return [key, { median, p95: sorted[Math.ceil(runs * 0.95) - 1] }];
}));
console.log(JSON.stringify({
  platform: process.platform, arch: process.arch, cpu: os.cpus()[0].model, os: os.release(), node: process.version,
  helperSha256: createHash('sha256').update(readFileSync(helper)).digest('hex'), samples, summary,
}, null, 2));
