import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../www/', import.meta.url));
const modelDir = process.env.MADOBE_ONNX_FIXTURE;
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const modelAsset = modelDir && pathname.startsWith('/model-fixture/');
  const directory = modelAsset ? resolve(modelDir) : resolve(root);
  const relative = modelAsset ? pathname.slice('/model-fixture/'.length) : pathname.slice(1) || 'index.html';
  const file = resolve(directory, relative);
  try {
    if (!file.startsWith(directory + '/')) throw new Error('invalid path');
    const { size } = await stat(file);
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]), size - 1) : size - 1;
    response.writeHead(range ? 206 : 200, {
      'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
      'Content-Length': end - start + 1,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range',
      ...(range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
    });
    if (request.method === 'HEAD') response.end();
    else createReadStream(file, { start, end }).pipe(response);
  } catch {
    response.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const local = 'http://127.0.0.1:' + server.address().port + '/';
const base = process.argv[2] ?? local;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const question = 'いま開いているウィンドウを確認して、名前を教えて。';
const preview = 'OpenRouter経由で';
const finalText = 'Notesが開いています。\n' + '🇯🇵 次の行は折り返して表示されます。'.repeat(6) + ' END';
const longModel = 'Fixture Long Model Name With Enough Words To Wrap Inside A Narrow Chat Window';
const toggleTask = 'Todoの「牛乳を買う」を完了にして。';
const swapTiles = 'TodoとNotesのタイルを入れ替えて。';
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'POST,OPTIONS' };

try {
  const context = await browser.newContext({
    viewport: process.env.MADOBE_CHAT_MOBILE ? { width: 390, height: 844 } : { width: 1500, height: 930 },
    colorScheme: 'dark',
  });
  await context.addInitScript(({ preview, finalText }) => {
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      const response = await fetchOriginal(...args);
      if (response.headers.get('X-Madobe-Stream-Fixture') !== '1') return response;
      const encoder = new TextEncoder();
      const event = content => encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(event(preview));
          globalThis.finishMadobeTestStream = () => {
            controller.enqueue(event(finalText));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          };
        },
      }), { headers: response.headers });
    };
  }, { preview, finalText });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const created = [];
  page.on('worker', worker => created.push(worker.url()));
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let challenge, visits = 0, requests = 0;
  await context.route('https://openrouter.ai/auth?**', async route => {
    const url = new URL(route.request().url());
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    challenge = url.searchParams.get('code_challenge');
    const callback = new URL(url.searchParams.get('callback_url'));
    assert.equal(callback.origin, new URL(base).origin);
    callback.searchParams.set('code', 'test-code');
    const state = url.searchParams.get('state');
    callback.searchParams.set('state', process.env.MADOBE_BAD_OAUTH_STATE ? state + 'wrong' : state);
    visits++;
    await route.fulfill({ status: 302, headers: { location: callback.href } });
  });
  await context.route('https://openrouter.ai/api/v1/**', async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (new URL(request.url()).pathname.endsWith('/models')) {
      return route.fulfill({ headers: cors, json: { data: [
        { id: 'test/selected-tool', name: 'Fixture Tool Model', supported_parameters: ['tools', 'tool_choice'] },
        { id: 'test/text-only', name: '軽量会話モデル', supported_parameters: [] },
        { id: 'test/long-name', name: longModel },
        ...Array.from({ length: 5 }, (_, index) => ({ id: 'test/model-' + index, name: 'Model ' + index })),
      ] } });
    }
    const body = request.postDataJSON();
    if (new URL(request.url()).pathname.endsWith('/auth/keys')) {
      assert.equal(body.code, 'test-code');
      assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge);
      return route.fulfill({ json: { key: 'sk-or-test-fixture' }, headers: cors });
    }
    requests++;
    assert.equal(request.headers().authorization, 'Bearer sk-or-test-fixture');
    if (body.model === 'test/text-only') {
      assert.equal(body.tools, undefined);
      return route.fulfill({ headers: { ...cors, 'Content-Type': 'text/event-stream' },
        body: 'data: ' + JSON.stringify({ choices: [{ delta: { content: '軽量会話モデルの返答。' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n' });
    }
    assert.equal(body.model, 'test/selected-tool');
    const latest = body.messages.findLast(message => message.role === 'user').content;
    if (latest === toggleTask || latest === swapTiles) {
      const tool = body.messages.at(-1);
      const calls = latest === swapTiles ? [{ name: 'arrange_tiles', args: { window: 'todo', placement: 'swap', target: 'notes' } }]
        : tool.role !== 'tool' ? [{ name: 'inspect_app', args: { window: 'todo' } }, { name: 'inspect_app', args: { window: 'settings' } }]
        : [{ name: 'operate_app', args: { window: 'todo', target: 'i1', action: 'click' } }];
      for (const call of calls) assert.ok(body.tools.some(entry => entry.function.name === call.name), call.name + ' must be advertised');
      if (tool.role === 'tool') {
        const [todo, settings] = body.messages.slice(-2).map(message => JSON.parse(message.content));
        assert.ok(todo.controls.some(control => control.id === 'i1' && control.checked === false));
        assert.equal(settings.window, 'settings');
      }
      const toolCalls = calls.map((call, index) => ({ index, id: 'desktop-call-' + index, function: { name: call.name, arguments: JSON.stringify(call.args) } }));
      const chunk = { choices: [{ delta: { tool_calls: toolCalls.reverse() }, finish_reason: 'tool_calls' }] };
      return route.fulfill({ headers: { ...cors, 'Content-Type': 'text/event-stream' }, body: 'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n' });
    }
    assert.equal(body.messages[1].content, question);
    const tool = body.messages.at(-1);
    let events;
    if (tool.role !== 'tool') {
      assert.equal(body.tools[0].function.name, 'list_windows');
      events = [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'list_', arguments: '{' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'windows', arguments: '}' } }] }, finish_reason: 'tool_calls' }] },
      ];
    } else {
      assert.equal(tool.tool_call_id, 'call-1');
      assert.ok(JSON.parse(tool.content).windows.some(window => window.title === 'Notes'));
      assert.equal(body.tool_choice, 'auto');
      return route.fulfill({
        headers: { ...cors, 'Content-Type': 'text/event-stream', 'X-Madobe-Stream-Fixture': '1',
          'Access-Control-Expose-Headers': 'X-Madobe-Stream-Fixture' },
        body: 'data: [DONE]\n\n',
      });
    }
    await route.fulfill({ headers: { ...cors, 'Content-Type': 'text/event-stream' },
      body: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n' });
  });
  if (!process.env.MADOBE_REAL_CHROME_AI) {
    await context.addInitScript(() => {
      function session() {
        return {
          clone: async () => session(),
          prompt: async (input, { responseConstraint }) => {
            const known = responseConstraint.properties.tool.enum;
            if (!['list_windows', 'inspect_app', 'operate_app', 'arrange_tiles'].every(name => known.includes(name))) throw new Error('Missing tool constraint');
            const { messages, results } = JSON.parse(input.split('Conversation and tool results:\n').at(-1));
            if (messages.at(-1).content.includes('タイルを入れ替えて')) return JSON.stringify({
              tool: 'arrange_tiles', window: 'todo', placement: 'swap', target: 'notes',
            });
            if (messages.at(-1).content.includes('紅茶')) return JSON.stringify(results.length ?
              { tool: 'operate_app', window: 'todo', target: 'input', action: 'setValue', value: '紅茶を買う', then_click: 'add' } :
              { tool: 'inspect_app', window: 'todo' });
            return JSON.stringify({ tool: !results.length && messages.at(-1).content.includes('ウィンドウ') ? 'list_windows' : 'none' });
          },
          promptStreaming: (messages) => {
            if (!messages[0].content.includes('"title":"Notes"')) throw new Error('Missing desktop tool result');
            return new ReadableStream({ start(controller) {
              controller.enqueue('Chrome経由で');
              controller.enqueue('Notesが開いています。');
              controller.close();
            }});
          },
          destroy() {},
        };
      }
      Object.defineProperty(globalThis, 'LanguageModel', {
        configurable: true,
        value: { availability: async () => 'available', create: async () => session() },
      });
    });
  }
  if (modelDir) await context.route('https://huggingface.co/LiquidAI/**', route => {
    const relative = new URL(route.request().url()).pathname.split('/').slice(5).join('/');
    return route.fulfill({ status: 302, headers: { ...cors, location: local + 'model-fixture/' + relative } });
  });

  const node = id => page.locator('#a11y [data-app="chat"][data-node="' + id + '"]');
  const act = async id => {
    const target = node(id);
    await target.waitFor({ state: 'attached' });
    await target.dispatchEvent('click');
  };
  const waitLabel = (id, phrase, timeout = 20_000) => node(id).filter({ hasText: phrase }).waitFor({ state: 'attached', timeout });
  const waitProposal = async (index, timeout) => {
    const id = 'message-' + index + '-body';
    await page.waitForFunction(messageId => !document.querySelector('#a11y-chat-stop') &&
      (document.getElementById('a11y-chat-' + messageId) || document.querySelector('#a11y-chat-status')), id, { timeout });
    const reply = (await node(id).allTextContents()).concat(await node('status').allTextContents()).join(' / ');
    assert.match(reply, /承認待ち/, 'Chat should show the approval proposal');
  };
  const send = async message => {
    await act('composer');
    await page.keyboard.insertText(message);
    await act('send');
  };

  await page.goto(base);
  await page.locator('#installed [data-launch="chat"]').click();
  await node('choose-chrome').waitFor({ state: 'attached' });
  assert.equal(created.length, 0, 'Chat startup should not load a model worker');
  await waitLabel('detail-onnx', '744 MB');
  if (process.env.MADOBE_CHAT_SCREENSHOT) {
    await page.waitForFunction(() => window.lastFrame && !window.lastFrame.animating);
    await page.screenshot({ path: process.env.MADOBE_CHAT_SCREENSHOT });
  }

  await act('choose-openrouter');
  if (process.env.MADOBE_BAD_OAUTH_STATE) {
    await waitLabel('connection-status', '認証に失敗');
    assert.equal(requests, 0);
    console.log('OpenRouter OAuth rejected an invalid state');
  } else {
    await waitLabel('model-heading', 'OpenRouter のモデルを選ぶ');
    if (process.env.MADOBE_CHAT_MOBILE) {
      await page.waitForFunction(label => {
        const { width, height } = document.querySelector('#screen').getBoundingClientRect();
        const { ops } = window.shell.frame(width, height);
        const words = new Set(label.split(' '));
        const parts = ops.flatMap(([kind, op]) =>
          kind === 'text' && op.color === 'accentText' && op.str && op.str.split(' ').every(word => words.has(word)) ? [op.str] : []);
        return parts.length > 1 && parts.join(' ') === label;
      }, longModel, { timeout: 5000 });
    }
    if (process.env.MADOBE_CHAT_SCREENSHOT) {
      await page.waitForFunction(() => !window.lastFrame?.animating);
      await page.screenshot({ path: process.env.MADOBE_CHAT_SCREENSHOT.replace(/\.png$/, '-models.png') });
    }
    assert.equal(visits, 1);
    assert.equal(new URL(page.url()).searchParams.has('code'), false);
    assert.equal(new URL(page.url()).searchParams.has('state'), false);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('madobe.openrouter.pkce.v1')), null);
    await act('model-next');
    await waitLabel('model-page', '2 / 2');
    await act('model-search');
    await page.keyboard.insertText('tool model');
    await waitLabel('model-0', 'Fixture Tool Model');
    await act('model-0');
    await waitLabel('provider', 'OpenRouter · Fixture Tool Model');
    await page.waitForFunction(() => {
      const { width, height } = document.querySelector('#screen').getBoundingClientRect();
      return window.shell.frame(width, height).ops.some(([kind, op]) =>
        kind === 'text' && op.str === 'OpenRouter · Fixture Tool Model');
    }, undefined, { timeout: 5000 });

    await act('composer');
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: question, selectionStart: question.length, selectionEnd: question.length });
    await page.waitForFunction(value => {
      const { width, height } = document.querySelector('#screen').getBoundingClientRect();
      return window.shell.frame(width, height).ops.some(([kind, op]) =>
        kind === 'text' && op.str === value && op.underline && op.color === 'text');
    }, question);
    assert.equal(await node('send').getAttribute('aria-disabled'), 'true');
    if (process.env.MADOBE_CHAT_SCREENSHOT) {
      await page.screenshot({ path: process.env.MADOBE_CHAT_SCREENSHOT.replace(/\.png$/, '-ime.png') });
    }
    await cdp.send('Input.insertText', { text: question });
    await waitLabel('composer', question);
    assert.equal(await node('send').getAttribute('aria-disabled'), null);
    await act('send');
    await waitLabel('message-1-body', preview);
    await waitLabel('message-1-name', '生成中');
    assert.equal(await node('message-1-body').textContent(), preview);
    await node('stop').waitFor({ state: 'attached' });
    if (process.env.MADOBE_CHAT_SCREENSHOT) {
      await page.screenshot({ path: process.env.MADOBE_CHAT_SCREENSHOT.replace(/\.png$/, '-preview.png') });
    }
    await page.evaluate(() => globalThis.finishMadobeTestStream());
    await waitLabel('message-1-body', preview + finalText);
    await node('stop').waitFor({ state: 'detached' });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const range = await page.evaluate(({ firstLine, selection, lastLineEnd }) => {
      const canvas = document.querySelector('#screen');
      const { x, y, width, height } = canvas.getBoundingClientRect();
      const lines = window.shell.frame(width, height).ops.filter(([kind]) => kind === 'text').map(([, op]) => op);
      const first = lines.find(op => op.str === firstLine);
      const last = lines.find(op => op.str.endsWith(lastLineEnd));
      if (!first || !last) throw new Error('Expected to see both ends of the response: ' + lines.map(op => op.str).join(' / '));
      const m = canvas.getContext('2d');
      m.save();
      m.font = `${first.weight} ${first.size}px system-ui, "Hiragino Sans", "Noto Sans JP", sans-serif`;
      const end = m.measureText(selection).width;
      const lastWidth = m.measureText(last.str).width;
      m.restore();
      return { x: x + first.x + 0.25, y: y + first.y, end: x + first.x + end, bottomX: x + last.x + lastWidth, bottomY: y + last.y };
    }, { firstLine: preview + finalText.split('\n')[0], selection: preview, lastLineEnd: 'END' });
    await page.evaluate(() => navigator.clipboard.writeText('before drag'));
    await page.mouse.move(range.x, range.y);
    await page.mouse.down();
    await page.mouse.move(range.end, range.y, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.press('ControlOrMeta+c');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), preview);
    await page.mouse.move(range.bottomX, range.bottomY);
    await page.mouse.down();
    await page.mouse.move(range.x, range.y, { steps: 12 });
    await page.mouse.up();
    await page.keyboard.press('ControlOrMeta+c');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), preview + finalText);
    if (process.env.MADOBE_CHAT_SCREENSHOT) {
      await page.screenshot({ path: process.env.MADOBE_CHAT_SCREENSHOT.replace(/\.png$/, '-selection.png') });
    }
    assert.equal(requests, 2);
    if (!process.env.MADOBE_CHAT_MOBILE) {
      const layout = () => page.evaluate(() => window.shell.getLayout());
      const todo = page.locator('#a11y-todo-i1');
      const approve = page.locator('#proposals [data-op="approve"]');
      await send(toggleTask);
      await waitProposal(3);
      assert.equal(await todo.getAttribute('aria-checked'), 'false');
      await page.locator('[data-center="activity"]').click();
      await approve.click();
      await todo.locator('xpath=self::*[@aria-checked="true"]').waitFor({ state: 'attached' });
      const before = await layout();
      await send(swapTiles);
      await waitProposal(5);
      assert.deepEqual(await layout(), before);
      if (process.env.MADOBE_CHAT_SCREENSHOT) {
        await page.screenshot({ path: process.env.MADOBE_CHAT_SCREENSHOT.replace(/\.png$/, '-proposal.png') });
      }
      await approve.click();
      const swapped = JSON.stringify(before.tiles, (_key, value) => value === 'todo' ? 'notes' : value === 'notes' ? 'todo' : value);
      await page.waitForFunction(expected => JSON.stringify(window.shell.getLayout().tiles) === expected, swapped);
    }
    const beforeTextOnly = requests;
    await act('change-provider');
    await act('choose-openrouter');
    await act('model-search');
    await page.keyboard.insertText('軽量会話');
    await waitLabel('model-0', '軽量会話モデル');
    await act('model-0');
    await waitLabel('provider', 'OpenRouter · 軽量会話モデル');
    await send('こんにちは');
    await waitLabel(process.env.MADOBE_CHAT_MOBILE ? 'message-3-body' : 'message-7-body', '軽量会話モデルの返答。');
    assert.equal(requests, beforeTextOnly + 1);
    await act('change-provider');
    await act('choose-chrome');
    if (process.env.MADOBE_REAL_CHROME_AI && await page.evaluate(async () => {
      return !globalThis.LanguageModel || await globalThis.LanguageModel.availability({
        expectedInputs: [{ type: 'text', languages: ['en', 'ja'] }],
        expectedOutputs: [{ type: 'text', languages: ['en', 'ja'] }],
      }) === 'unavailable';
    })) {
      await waitLabel('connection-status', '利用できません');
      console.log('Chrome built-in AI unavailable in this browser profile');
    } else {
      await waitLabel('provider', 'Chrome 内蔵 AI');
      assert.equal(await node('message-0-body').count(), 0, 'Cloud chat history is isolated from local providers');
      await send(question);
      await waitLabel('message-1-body', 'Notes');
      if (!process.env.MADOBE_REAL_CHROME_AI && !process.env.MADOBE_CHAT_MOBILE) {
        const task = page.locator('#a11y [data-app="todo"][role="checkbox"]').filter({ hasText: '紅茶を買う' });
        await send('Todoに「紅茶を買う」を追加して。');
        await waitProposal(3);
        assert.equal(await task.count(), 0);
        await page.locator('#proposals [data-op="approve"]').click();
        await task.waitFor({ state: 'attached' });
        const before = await page.evaluate(() => window.shell.getLayout().tiles);
        await send(swapTiles);
        await waitProposal(5);
        const reject = page.locator('#proposals [data-op="reject"]');
        await reject.click();
        await reject.waitFor({ state: 'detached' });
        assert.deepEqual(await page.evaluate(() => window.shell.getLayout().tiles), before);
      }
      await act('change-provider');
      console.log('Chrome adapter completed a structured tool round');
    }
    if (modelDir) {
      await act('choose-onnx');
      await waitLabel('provider', 'LFM2.5 JP · ONNX', 120_000);
      assert.ok(created.some(url => url.endsWith('/chat-onnx-worker.js')));
      await page.evaluate(() => {
        globalThis.madobeOnnxPreview = [];
        const observer = new MutationObserver(() => {
          const who = document.querySelector('#a11y-chat-message-1-name')?.textContent;
          const content = document.querySelector('#a11y-chat-message-1-body')?.textContent;
          if (who?.includes('生成中') && content && content !== '応答を待っています…') globalThis.madobeOnnxPreview.push(content);
        });
        observer.observe(document.querySelector('#a11y'), { childList: true, subtree: true, characterData: true });
      });
      await send(question);
      await waitLabel('message-1-body', 'Notes', 60_000);
      await node('stop').waitFor({ state: 'detached' });
      const onnxPreview = await page.evaluate(() => globalThis.madobeOnnxPreview);
      assert.ok(onnxPreview.length > 0, 'The ONNX UI paints text before generation ends');
      assert.ok(onnxPreview.every(content => !content.includes('<|tool_call_')));
      if (process.env.MADOBE_CHAT_SCREENSHOT) {
        await page.screenshot({ path: process.env.MADOBE_CHAT_SCREENSHOT.replace(/\.png$/, '-onnx.png') });
      }
      console.log('ONNX WebGPU reply:', await node('message-1-body').textContent());
      if (!process.env.MADOBE_CHAT_MOBILE) {
        const approve = page.locator('#proposals [data-op="approve"]');
        const task = page.locator('#a11y-todo-i3');
        await send('Todoの「PR をレビューする」を完了にして。');
        await waitProposal(3, 60_000);
        assert.equal(await task.getAttribute('aria-checked'), 'false');
        await approve.click();
        await task.locator('xpath=self::*[@aria-checked="true"]').waitFor({ state: 'attached' });
        const before = await page.evaluate(() => window.shell.getLayout().tiles);
        await send('タイルの並び替えツールで、Todo と Notes の位置を入れ替えて。');
        await waitProposal(5, 60_000);
        assert.deepEqual(await page.evaluate(() => window.shell.getLayout().tiles), before);
        await approve.click();
        const swapped = JSON.stringify(before, (_key, value) => value === 'todo' ? 'notes' : value === 'notes' ? 'todo' : value);
        await page.waitForFunction(expected => JSON.stringify(window.shell.getLayout().tiles) === expected, swapped);
        console.log('ONNX WebGPU completed an app action and tile swap after approval');
      }
    }
    console.log('OpenRouter completed the PKCE redirect and streamed a tool round with fixture responses');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
