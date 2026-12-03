import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { test } from 'node:test';
import { createEndpointChatProvider } from '../native/chat-endpoint.ts';
import { ChatProviderError } from '../src/apps/chat-provider.ts';

const messages = [
  { role: 'user', content: 'こんばんは' },
  { role: 'assistant', content: 'こんにちは' },
  { role: 'user', content: '続きをお願いします' },
] as const;

async function collect(stream: AsyncIterable<string>) {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

async function withServer(handler: RequestListener, run: (endpoint: string) => Promise<void>) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await run(`http://127.0.0.1:${address.port}/v1/chat/completions`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test('model endpoint receives the full conversation and streams complete UTF-8 deltas', async () => {
  let received: unknown;
  let auth: string | undefined;
  await withServer(async (req, res) => {
    auth = req.headers.authorization;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    received = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const first = Buffer.from(': ping\r\n\r\ndata: {"choices":[{"delta":{"content":"日本"}}]}\r\n\r\n');
    const split = first.indexOf(Buffer.from('日')) + 1;
    res.write(first.subarray(0, split));
    res.write(first.subarray(split, -1));
    res.write('\ndata: {"choices":[]}\n\ndata: {"choices":[{"delta":{"content":"語"}}]}\n\n');
    res.end('data: [DONE]\n\n');
  }, async endpoint => {
    const provider = createEndpointChatProvider({ endpoint, model: 'custom-model' }, 'test-key');
    assert.match(provider.label(), /^custom-model · 127\.0\.0\.1:/);
    assert.deepEqual(await collect(provider.stream({ messages, signal: new AbortController().signal })), ['日本', '語']);
  });
  assert.deepEqual(received, { model: 'custom-model', messages, stream: true });
  assert.equal(auth, 'Bearer test-key');
});

test('model completion handles JSON fallback, authorization errors and incomplete streams', async () => {
  for (const [status, type, body, code] of [
    [200, 'application/json', '{"choices":[{"message":{"content":"fallback"}}]}', null],
    [200, 'text/event-stream', 'data: {"choices":[{"delta":{"content":"fallback"},"finish_reason":"stop"}]}\r\r', null],
    [401, 'application/json', '{"error":{"message":"private provider detail"}}', 'authentication'],
    [200, 'text/event-stream', 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', 'response'],
    [200, 'text/event-stream', 'data: {"error":{"message":"private provider detail"}}\n\n', 'response'],
  ] as const) {
    await withServer((_, res) => {
      res.writeHead(status, { 'Content-Type': type });
      res.end(body);
    }, async endpoint => {
      const provider = createEndpointChatProvider({ endpoint, model: 'configured' });
      const result = collect(provider.stream({ messages, signal: new AbortController().signal }));
      if (code) await assert.rejects(result, error => error instanceof ChatProviderError && error.code === code);
      else assert.deepEqual(await result, ['fallback']);
    });
  }
});

test('model endpoint rejects credentials in the URL, insecure remote HTTP, and redirect responses', async () => {
  for (const endpoint of ['https://key@example.test/v1/chat/completions', 'http://example.test/v1/chat/completions']) {
    assert.throws(() => createEndpointChatProvider({ endpoint, model: 'm' }));
  }
  let followed = false;
  await withServer((req, res) => {
    if (req.url === '/redirected') followed = true;
    res.writeHead(307, { Location: '/redirected' });
    res.end();
  }, async endpoint => {
    const provider = createEndpointChatProvider({ endpoint, model: 'm' });
    await assert.rejects(
      collect(provider.stream({ messages, signal: new AbortController().signal })),
      error => error instanceof ChatProviderError && error.code === 'network',
    );
  });
  assert.equal(followed, false);
});

test('Stop aborts an in-flight HTTP stream', { timeout: 5000 }, async () => {
  let disconnected!: Promise<unknown>;
  await withServer((_, res) => {
    disconnected = once(res, 'close');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
  }, async endpoint => {
    const controller = new AbortController();
    const provider = createEndpointChatProvider({ endpoint, model: 'streaming' });
    const stream = provider.stream({ messages, signal: controller.signal })[Symbol.asyncIterator]();
    assert.equal((await stream.next()).value, 'first');
    controller.abort();
    await assert.rejects(stream.next(), { name: 'AbortError' });
    await disconnected;
  });
});
