import { text } from '../../locale.ts';
import { ChatProviderError } from '../../apps/chat-provider.ts';
import type { ChatChoice, ChatModel, ChatModelPicker, ChatProvider } from '../../apps/chat-provider.ts';
import { dataEvents } from '../../apps/chat-sse.ts';
import { assistantInstructions, desktopTools, maxToolCalls, maxToolRounds, proposalReply, runDesktopCalls, toolData, toolInstructions } from '../../apps/chat-tools.ts';
import type { RunDesktopTool } from '../../apps/chat-tools.ts';

const origin = 'https://openrouter.ai';
const transactionKey = 'madobe.openrouter.pkce.v1';
type RouterModel = ChatModel & { tools: boolean };
const autoModel: RouterModel = { id: 'openrouter/auto', label: 'Auto', tools: true };

interface Transaction {
  state: string;
  verifier: string;
  time: number;
}

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function authorize(signal: AbortSignal) {
  if (!globalThis.crypto?.subtle) throw new ChatProviderError('unavailable');
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  signal.throwIfAborted();
  const callback = new URL(location.href);
  for (const key of ['code', 'state', 'error', 'error_description']) callback.searchParams.delete(key);
  const url = new URL('/auth', origin);
  url.search = new URLSearchParams({ callback_url: callback.href, code_challenge: challenge, code_challenge_method: 'S256', state, key_label: 'Madobe' }).toString();
  sessionStorage.setItem(transactionKey, JSON.stringify({ state, verifier, time: Date.now() } satisfies Transaction));
  location.assign(url);
}

export function openRouterChoice(runTool: RunDesktopTool): { choice: ChatChoice; returning: boolean; resume(): string | undefined } {
  const callback = new URL(location.href);
  let transaction: Transaction | undefined;
  const code = callback.searchParams.get('code');
  const state = callback.searchParams.get('state');
  const returned = Boolean(code || callback.searchParams.has('error'));
  try {
    const stored = returned && sessionStorage.getItem(transactionKey);
    if (stored) {
      sessionStorage.removeItem(transactionKey);
      transaction = JSON.parse(stored);
      for (const key of ['code', 'state', 'error', 'error_description']) callback.searchParams.delete(key);
      history.replaceState(history.state, '', callback);
    }
  } catch { /* Session storage may be disabled. Starting OAuth will report an error. */ }

  let key: string | undefined;
  let resume = Boolean(transaction);
  return {
    returning: resume,
    resume() {
      if (!resume) return;
      resume = false;
      return 'openrouter';
    },
    choice: {
      id: 'openrouter',
      label: () => 'OpenRouter',
      detail: () => text('クラウド · 会話と、操作に必要な窓・操作項目の情報を OpenRouter に送信',
        'Cloud · Sends chat and the window and control information needed for operations to OpenRouter'),
      async connect(signal, progress) {
        if (key) return modelPicker(key, runTool, () => { key = undefined; }, signal, progress);
        if (!transaction) {
          progress(text('OpenRouterを開いています…', 'Opening OpenRouter…'));
          await authorize(signal);
          return;
        }
        const saved = transaction;
        transaction = undefined;
        if (!code || state !== saved.state || typeof saved.verifier !== 'string' || !Number.isFinite(saved.time) ||
            Date.now() - saved.time > 15 * 60_000 || saved.time > Date.now()) throw new ChatProviderError('authentication');
        progress(text('OpenRouterに接続しています…', 'Connecting to OpenRouter…'));
        const response = await fetch(new URL('/api/v1/auth/keys', origin), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, redirect: 'error',
          body: JSON.stringify({ code, code_verifier: saved.verifier, code_challenge_method: 'S256' }),
        }).catch(() => { signal.throwIfAborted(); throw new ChatProviderError('network'); });
        if (!response.ok) throw new ChatProviderError('authentication');
        const received = (await response.json()).key;
        if (typeof received !== 'string' || !received.startsWith('sk-or-')) throw new ChatProviderError('authentication');
        signal.throwIfAborted();
        key = received;
        return modelPicker(key, runTool, () => { key = undefined; }, signal, progress);
      },
    },
  };
}

async function modelPicker(key: string, runTool: RunDesktopTool, invalidate: () => void, signal: AbortSignal,
  progress: (message: string) => void): Promise<ChatModelPicker> {
  progress(text('OpenRouter のモデルを読み込んでいます…', 'Loading OpenRouter models…'));
  const models = new Map<string, RouterModel>([[autoModel.id, autoModel]]);
  let notice: string | undefined;
  try {
    const response = await fetch(new URL('/api/v1/models?output_modalities=text', origin), { signal, redirect: 'error' });
    if (!response.ok) throw new Error('Model catalog failed');
    const catalog = (await response.json()).data;
    if (!Array.isArray(catalog)) throw new Error('Invalid model catalog');
    for (const model of catalog) {
      if (typeof model?.id !== 'string' || !model.id || models.has(model.id)) continue;
      if (Array.isArray(model.architecture?.input_modalities) && !model.architecture.input_modalities.includes('text')) continue;
      const parameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : [];
      models.set(model.id, { id: model.id, label: typeof model.name === 'string' && model.name.trim() ? model.name : model.id,
        tools: parameters.includes('tools') && parameters.includes('tool_choice') });
    }
  } catch {
    signal.throwIfAborted();
    notice = text('モデル一覧を取得できませんでした。Auto で接続できます。', 'Could not load the model catalog. Auto is available.');
  }
  return {
    models: [...models.values()], notice,
    select(id) {
      const model = models.get(id);
      if (!model) throw new ChatProviderError('configuration');
      return createProvider(key, model, runTool, invalidate);
    },
  };
}

interface CallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

function createProvider(key: string, model: RouterModel, runTool: RunDesktopTool, invalidate: () => void): ChatProvider {
  let routedModel = '';
  return {
    label: () => 'OpenRouter · ' + (model.id === autoModel.id && routedModel ? 'Auto → ' + routedModel : model.label),
    async *stream({ messages, signal }) {
      const transcript: unknown[] = [{ role: 'system', content: model.tools ? toolInstructions : assistantInstructions }, ...messages];
      for (let round = 0; round <= maxToolRounds; round++) {
        const toolsAllowed = model.tools && round < maxToolRounds;
        const response = await fetch(new URL('/api/v1/chat/completions', origin), {
          method: 'POST', signal, redirect: 'error',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify({ model: model.id, messages: transcript, stream: true,
            ...(model.tools ? { tools: desktopTools, tool_choice: toolsAllowed ? 'auto' : 'none',
              provider: { require_parameters: true } } : {}) }),
        }).catch(() => { signal.throwIfAborted(); throw new ChatProviderError('network'); });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if (response.status === 401 || response.status === 403) {
            invalidate();
            throw new ChatProviderError('authentication');
          }
          throw new ChatProviderError(response.status === 429 ? 'busy' : 'response');
        }
        if (!response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
          await response.body?.cancel().catch(() => {});
          throw new ChatProviderError('response');
        }
        let content = '';
        let finished = false;
        const calls = new Map<number, { id: string; name: string; arguments: string }>();
        for await (const data of dataEvents(response.body)) {
          if (data.trim() === '[DONE]') { finished = true; break; }
          const chunk = JSON.parse(data);
          if (chunk.error || !Array.isArray(chunk.choices)) throw new ChatProviderError('response');
          if (typeof chunk.model === 'string') routedModel = chunk.model;
          const choice = chunk.choices[0];
          if (typeof choice?.finish_reason === 'string') finished = true;
          if (typeof choice?.delta?.content === 'string') {
            content += choice.delta.content;
            yield choice.delta.content;
          }
          for (const delta of (choice?.delta?.tool_calls ?? []) as CallDelta[]) {
            const index = delta.index ?? 0;
            if (!toolsAllowed || !Number.isInteger(index) || index < 0 || index >= maxToolCalls) throw new ChatProviderError('response');
            const call = calls.get(index) ?? { id: '', name: '', arguments: '' };
            call.id += delta.id ?? '';
            call.name += delta.function?.name ?? '';
            call.arguments += delta.function?.arguments ?? '';
            calls.set(index, call);
          }
        }
        if (!finished) throw new ChatProviderError('response');
        if (!calls.size) return;
        const pending = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
        if (pending.some(call => !call.id || !call.name) || new Set(pending.map(call => call.id)).size !== pending.length) {
          throw new ChatProviderError('response');
        }
        const results = runDesktopCalls(runTool, pending.map(call => {
          let parameters: unknown = null;
          try { parameters = JSON.parse(call.arguments || '{}'); } catch { /* The executor reports invalid arguments. */ }
          return { name: call.name, parameters };
        }), signal);
        if (content.trim()) yield '\n\n';
        const proposal = results.find(result => result.kind === 'proposal');
        if (proposal) {
          yield proposalReply(proposal);
          return;
        }
        transcript.push({ role: 'assistant', content: content || null,
          tool_calls: pending.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: args || '{}' } })) },
        ...results.map((result, index) => ({ role: 'tool', tool_call_id: pending[index].id, content: JSON.stringify(toolData(result)) })));
      }
    },
  };
}
