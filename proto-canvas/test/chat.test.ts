import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createChatManifest } from '../src/apps/chat.ts';
import type { ChatMessage, ChatProvider } from '../src/apps/chat-provider.ts';
import { memoryStorage } from '../src/cache.ts';
import { createPlatform } from '../src/platform/platform.ts';
import { memoryKeyValue } from '../src/platform/services.ts';
import type { ActionName } from '../src/protocol.ts';

test('Chat passes the conversation to an injected provider, retries a failure and drops text from a stopped request', async () => {
  const requests: { messages: readonly ChatMessage[]; signal: AbortSignal }[] = [];
  let releaseLateChunk!: () => void;
  const delayed = new Promise<void>(resolve => { releaseLateChunk = resolve; });
  const provider: ChatProvider = {
    label: () => 'Test model',
    async *stream(request) {
      assert.equal(request.signal.aborted, false);
      const attempt = requests.push(request);
      if (attempt === 1) throw Error('temporary failure');
      if (attempt === 3) {
        await delayed;
        yield 'late chunk';
      } else {
        yield 'A';
        yield ' reply';
      }
    },
  };
  const kv = memoryKeyValue();
  const boot = () => createPlatform({
    apps: [createChatManifest(provider)], initial: ['chat'], kv,
    measure: (value, size) => value.length * size * 0.6,
    templates: memoryStorage(),
  });
  const { shell } = boot();
  const tree = shell.tree('chat');
  const act = (target: string, action: ActionName, data?: string) =>
    assert.equal(shell.dispatch({ app: 'chat', target, action, data, by: 'human' }).result, 'ok');

  assert.equal(tree.get('provider')?.label, 'Test model');
  act('composer', 'setValue', 'First message');
  act('send', 'click');
  await setImmediate();
  assert.equal(tree.get('status')?.operation?.state, 'failed');
  act('retry', 'click');
  await setImmediate();
  assert.equal(tree.get('message-1-body')?.label, 'A reply');
  assert.deepEqual(requests[1].messages, [{ role: 'user', content: 'First message' }]);

  const followUp = 'A long follow-up keeps the stop button in view. '.repeat(18).trimEnd();
  act('composer', 'setValue', followUp);
  act('composer', 'click');
  assert.deepEqual(requests[2].messages, [
    { role: 'user', content: 'First message' },
    { role: 'assistant', content: 'A reply' },
    { role: 'user', content: followUp },
  ]);
  shell.frame(420, 320);
  assert.equal(shell.accessibility().rects.get('chat/stop')?.h, 32);
  act('stop', 'click');
  assert.equal(requests[2].signal.aborted, true);
  releaseLateChunk();
  await setImmediate();
  assert.equal(tree.get('message-3-body'), undefined);
  assert.equal(boot().shell.tree('chat').get('message-1-body')?.label, 'A reply');
});
