import { readFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { ChatProviderError } from '../src/apps/chat-provider.ts';
import type { ChatProvider } from '../src/apps/chat-provider.ts';

interface EndpointConfig {
  endpoint: string;
  model: string;
}

interface Completion {
  error?: unknown;
  choices?: {
    delta?: { content?: unknown };
    message?: { content?: unknown };
    finish_reason?: unknown;
  }[];
}

/** Assemble complete SSE events independently of the HTTP and UTF-8 chunk boundaries. */
async function* dataEvents(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const eol = /\r\n|[\r\n]/g;
  let buffer = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      eol.lastIndex = 0;
      let consumed = 0;
      for (let match = eol.exec(buffer); match; match = eol.exec(buffer)) {
        // Leave a trailing CR buffered until the next read can resolve CRLF.
        if (!done && match[0] === '\r' && match.index === buffer.length - 1) break;
        const line = buffer.slice(consumed, match.index);
        consumed = eol.lastIndex;
        if (!line && data.length) {
          yield data.join('\n');
          data = [];
        } else if (line === 'data' || line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (done) return;
      buffer = buffer.slice(consumed);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function completion(value: unknown): NonNullable<Completion['choices']> {
  if (typeof value !== 'object' || !value) throw new ChatProviderError('response');
  const { error, choices } = value as Completion;
  if (error || !Array.isArray(choices)) throw new ChatProviderError('response');
  return choices;
}

export function createEndpointChatProvider(config: EndpointConfig, apiKey?: string): ChatProvider {
  const endpoint = URL.parse(config.endpoint);
  const model = config.model.trim();
  const loopback = endpoint && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (!endpoint || (endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:')) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !model || /[\r\n]/.test(model))
    throw new Error('Chat の endpoint には HTTPS またはループバックの HTTP URL、model にはモデル名を指定してください');

  const headers = new Headers({ Accept: 'text/event-stream, application/json', 'Content-Type': 'application/json' });
  if (apiKey) {
    try {
      headers.set('Authorization', `Bearer ${apiKey}`);
    } catch {
      throw new Error('MADOBE_CHAT_API_KEY に無効な文字が含まれています');
    }
  }

  return {
    label: () => `${model} · ${endpoint.host}`,
    async *stream({ messages, signal }) {
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST', headers, signal, redirect: 'error',
          body: JSON.stringify({ model, messages, stream: true }),
        });
      } catch {
        signal.throwIfAborted();
        throw new ChatProviderError('network');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const { status } = response;
        throw new ChatProviderError(status === 401 || status === 403 ? 'authentication' : status === 429 ? 'busy' : 'response');
      }

      try {
        const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        if (contentType === 'application/json') {
          const content = completion(await response.json())[0]?.message?.content;
          if (typeof content === 'string') yield content;
          else throw new ChatProviderError('response');
          return;
        }
        if (!response.body || contentType !== 'text/event-stream') {
          await response.body?.cancel();
          throw new ChatProviderError('response');
        }
        let finished = false;
        for await (const data of dataEvents(response.body)) {
          if (data.trim() === '[DONE]') return;
          const choice = completion(JSON.parse(data))[0];
          if (typeof choice?.finish_reason === 'string') finished = true;
          const delta = choice?.delta?.content;
          if (typeof delta === 'string' && delta) yield delta;
        }
        if (!finished) throw new ChatProviderError('response');
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ChatProviderError) throw error;
        throw new ChatProviderError('response');
      }
    },
  };
}

export function loadEndpointChatProvider(path: string, apiKey?: string, optional = false): ChatProvider | undefined {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`Chat の設定ファイルを読み込めません (${path})`);
  }
  let config: Partial<EndpointConfig> | null;
  try {
    config = JSON.parse(json);
  } catch {
    throw new Error(`Chat の設定ファイルを JSON として読み込めません (${path})`);
  }
  if (typeof config?.endpoint !== 'string' || typeof config.model !== 'string')
    throw new Error('Chat の設定ファイルには endpoint と model が必要です');
  return createEndpointChatProvider({ endpoint: config.endpoint, model: config.model }, apiKey);
}
