import { text } from '../locale.ts';
import type { AppManifest, AppServices } from '../platform/types.ts';
import type { NodeId, SemanticNode, TreeUpdate } from '../protocol.ts';
import type { App } from './app.ts';
import { ChatProviderError, localChatProvider } from './chat-provider.ts';
import type { ChatChoice, ChatMessage, ChatModelPicker, ChatProvider, ChatProviderErrorCode } from './chat-provider.ts';

const historyKey = 'conversation.v1';
const buttonActions = ['click', 'focus'] as const;
const modelsPerPage = 6;
type Outcome = 'failed' | 'stopped' | ChatProviderErrorCode;
export interface ChatStartup {
  choices: readonly ChatChoice[];
  resume?(): string | undefined;
}

function statusLabel(outcome: Outcome | null): string {
  switch (outcome) {
    case null: return text('応答中…', 'Responding…');
    case 'stopped': return text('応答を停止しました。', 'Response stopped.');
    case 'configuration': return text('Chat の設定を確認して Madobe を再起動してください。', 'Check the Chat configuration and restart Madobe.');
    case 'network': return text('モデルサーバーに接続できませんでした。', 'Could not connect to the model server.');
    case 'authentication': return text('モデルサーバーの認証に失敗しました。', 'The model server rejected authentication.');
    case 'busy': return text('モデルサーバーの利用上限に達しました。', 'The model server rate limit was reached.');
    case 'unavailable': return text('このブラウザでは選んだモデルを利用できません。', 'The selected model is unavailable in this browser.');
    case 'response': return text('モデルサーバーから応答を受け取れませんでした。', 'The model server did not return a complete reply.');
    case 'failed': return text('応答を受け取れませんでした。再試行できます。', 'Could not get a reply. You can retry.');
  }
}

function readHistory(storage: AppServices['storage'], key: string): ChatMessage[] {
  const saved = storage.get(key);
  if (!saved.ok || !saved.value) return [];
  try {
    const parsed: unknown = JSON.parse(saved.value);
    if (Array.isArray(parsed) && parsed.every((message): message is ChatMessage =>
      message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')) return parsed;
  } catch { /* An unreadable conversation starts empty. */ }
  return [];
}

function createChat(id: string, storage: AppServices['storage'], initial: ChatProvider, startup?: ChatStartup): App {
  let emit: (update: TreeUpdate) => void = () => {};
  let provider = startup ? undefined : initial;
  let key = historyKey;
  let messages = provider ? readHistory(storage, key) : [];
  let draft = '';
  let focus: NodeId | null = 'composer';
  let visibleIds = new Set<NodeId>();
  let pending: { controller: AbortController; reply: string } | null = null;
  let outcome: Outcome | null = null;
  let connecting: AbortController | undefined;
  let progress = '';
  let picker: { choice: ChatChoice; options: ChatModelPicker; query: string; page: number } | undefined;

  const save = () => storage.set(key, JSON.stringify(messages));
  const canRetry = () => !pending && messages.at(-1)?.role === 'user';
  const matchingModels = () => {
    if (!picker) return [];
    const words = picker.query.toLowerCase().trim().split(/\s+/);
    return picker.options.models.filter(model => words.every(word =>
      model.label.toLowerCase().includes(word) || model.id.toLowerCase().includes(word)));
  };
  const publish = (root?: NodeId) => {
    if (picker) {
      const matches = matchingModels();
      const last = Math.max(0, Math.ceil(matches.length / modelsPerPage) - 1);
      const first = picker.page * modelsPerPage;
      const results = matches.slice(first, first + modelsPerPage);
      const nodes: SemanticNode[] = [
        { id: 'root', role: 'x-window', label: 'Chat', children: ['model-heading', 'model-search', ...(picker.options.notice ? ['model-notice'] : []),
          ...(results.length ? results.map((_, index) => 'model-' + index) : ['model-empty']), 'model-controls'] },
        { id: 'model-heading', role: 'heading', label: text('OpenRouter のモデルを選ぶ', 'Choose an OpenRouter model') },
        { id: 'model-search', role: 'textbox', label: text('モデル名を検索', 'Search models'), value: picker.query, actions: ['focus', 'setValue'] },
        { id: 'model-controls', role: 'group', children: ['model-back', 'model-prev', 'model-next', 'model-page'] },
        { id: 'model-back', role: 'button', label: text('戻る', 'Back'), actions: [...buttonActions] },
        { id: 'model-prev', role: 'button', label: text('前へ', 'Previous'), disabled: picker.page === 0, actions: [...buttonActions] },
        { id: 'model-next', role: 'button', label: text('次へ', 'Next'), disabled: picker.page >= last, actions: [...buttonActions] },
        { id: 'model-page', role: 'paragraph', label: (picker.page + 1) + ' / ' + (last + 1) },
      ];
      if (picker.options.notice) nodes.push({ id: 'model-notice', role: 'paragraph', label: picker.options.notice, multiline: true });
      if (!results.length) nodes.push({ id: 'model-empty', role: 'paragraph', label: text('一致するモデルがありません。', 'No matching models.') });
      results.forEach((model, index) => nodes.push({ id: 'model-' + index, role: 'button', label: model.label, multiline: true, actions: [...buttonActions] }));
      emitNodes(nodes, root);
      return;
    }
    if (!provider && startup) {
      const nodes: SemanticNode[] = [
        { id: 'root', role: 'x-window', label: 'Chat', children: ['choose-heading', ...startup.choices.map(choice => 'choice-row-' + choice.id),
          ...(connecting || outcome ? ['connection-status'] : []), ...(connecting ? ['cancel-connect'] : [])] },
        { id: 'choose-heading', role: 'heading', label: text('モデルを選ぶ', 'Choose a model') },
      ];
      for (const choice of startup.choices) nodes.push(
        { id: 'choice-row-' + choice.id, role: 'list', label: choice.label(), children: ['choose-' + choice.id, 'detail-' + choice.id] },
        { id: 'choose-' + choice.id, role: 'button', label: choice.label(), actions: [...buttonActions], disabled: Boolean(connecting) },
        { id: 'detail-' + choice.id, role: 'paragraph', label: choice.detail(), multiline: true },
      );
      if (connecting || outcome) nodes.push({ id: 'connection-status', role: 'paragraph', multiline: true, label: connecting ? progress : statusLabel(outcome),
        operation: { state: connecting ? 'running' : 'failed', code: outcome ?? undefined } });
      if (connecting) nodes.push({ id: 'cancel-connect', role: 'button', label: text('キャンセル', 'Cancel'), actions: [...buttonActions] });
      emitNodes(nodes, root);
      return;
    }
    const shown: ChatMessage[] = pending ? [...messages, { role: 'assistant', content: pending.reply }] : messages;
    const controls = pending ? ['stop'] : canRetry() && !draft.trim() ? ['retry'] : ['send'];
    const nodes: SemanticNode[] = [
      { id: 'root', role: 'x-window', label: 'Chat', children: ['provider', 'header', 'history', ...(outcome ? ['status'] : []), 'entry'] },
      { id: 'header', role: 'group', label: text('会話設定', 'Conversation controls'), children: [...(startup ? ['change-provider'] : []), 'reset'] },
      { id: 'provider', role: 'heading', label: (provider ?? initial).label(), multiline: true },
      { id: 'reset', role: 'button', label: text('会話をリセット', 'Reset chat'), actions: [...buttonActions], disabled: !shown.length },
      { id: 'history', role: 'log', label: text('会話履歴', 'Conversation'), children: shown.length ? shown.map((_, index) => `message-${index}`) : ['empty'] },
      { id: 'entry', role: 'group', label: text('メッセージ作成', 'Compose'), children: ['composer', ...controls] },
      { id: 'composer', role: 'textbox', label: text('メッセージを入力', 'Type a message'), value: draft, actions: ['focus', 'setValue', 'click'] },
    ];
    if (startup) nodes.push({ id: 'change-provider', role: 'button', label: text('モデルを変える', 'Change model'), actions: [...buttonActions] });
    if (!shown.length) nodes.push({ id: 'empty', role: 'paragraph', multiline: true, label: text(
      'メッセージを送って会話を始めましょう。', 'Send a message to start the conversation.',
    ) });
    for (const [index, message] of shown.entries()) {
      const key = `message-${index}`;
      const preview = Boolean(pending && index === messages.length);
      const speaker = message.role === 'user' ? text('あなた', 'You')
        : preview ? text('エージェント · 生成中', 'Agent · Generating') : text('エージェント', 'Agent');
      nodes.push(
        { id: key, role: 'list', label: speaker, children: [`${key}-name`, `${key}-body`] },
        { id: `${key}-name`, role: 'paragraph', label: speaker, ...(preview ? { operation: { state: 'running' } } : {}) },
        { id: `${key}-body`, role: 'paragraph', label: preview && !message.content ? text('応答を待っています…', 'Waiting for a response…') : message.content,
          multiline: true, selectable: !preview || Boolean(message.content) },
      );
    }
    const action = controls[0];
    nodes.push({ id: action, role: 'button', label: action === 'stop' ? text('停止', 'Stop') : action === 'retry' ? text('再試行', 'Retry') : text('送信', 'Send'),
      actions: [...buttonActions], disabled: action === 'send' && !draft.trim() });
    if (outcome) nodes.push({
      id: 'status', role: 'paragraph', multiline: true,
      label: statusLabel(outcome),
      operation: { state: outcome === 'stopped' ? 'ready' : 'failed', code: outcome },
    });
    emitNodes(nodes, root);
  };

  function emitNodes(nodes: SemanticNode[], root?: NodeId) {
    const nextIds = new Set(nodes.map(node => node.id));
    if (focus && !nextIds.has(focus)) focus = provider ? 'composer' : null;
    emit({ t: 'tree-update', app: id, root, focus, nodes, remove: [...visibleIds].filter(node => !nextIds.has(node)) });
    visibleIds = nextIds;
  }

  function startProvider(choice: ChatChoice, connected: ChatProvider) {
    picker = undefined;
    provider = connected;
    key = choice.id === 'demo' ? historyKey : historyKey + '.' + choice.id;
    messages = readHistory(storage, key);
    draft = '';
    focus = 'composer';
  }

  async function choose(choice: ChatChoice) {
    if (connecting) return;
    const controller = new AbortController();
    connecting = controller;
    outcome = null;
    progress = text('モデルを準備しています…', 'Preparing model…');
    focus = null;
    publish();
    try {
      const connected = await choice.connect(controller.signal, message => {
        if (connecting !== controller) return;
        progress = message;
        publish();
      });
      if (connecting !== controller) {
        if (connected && 'stream' in connected) connected.close?.();
        return;
      }
      if (connected) {
        if ('models' in connected) {
          picker = { choice, options: connected, query: '', page: 0 };
          focus = 'model-search';
        } else startProvider(choice, connected);
      }
    } catch (error) {
      if (connecting === controller) outcome = error instanceof ChatProviderError ? error.code : 'failed';
    } finally {
      if (connecting === controller) {
        connecting = undefined;
        publish();
      }
    }
  }

  function finish(run: NonNullable<typeof pending>, result: typeof outcome) {
    if (pending !== run) return;
    pending = null;
    outcome = result;
    if ((!result || result === 'stopped') && run.reply.trim()) {
      messages.push({ role: 'assistant', content: run.reply });
      save();
    }
    publish();
  }

  function requestReply() {
    const active = provider;
    if (!active) return;
    const run = { controller: new AbortController(), reply: '' };
    pending = run;
    outcome = null;
    focus = 'composer';
    const snapshot = messages.map(message => ({ ...message }));
    publish();
    void (async () => {
      try {
        for await (const delta of active.stream({ messages: snapshot, signal: run.controller.signal })) {
          if (pending !== run) return;
          run.reply += delta;
          publish();
        }
        finish(run, run.reply.trim() ? null : 'failed');
      } catch (error) {
        finish(run, error instanceof ChatProviderError ? error.code : 'failed');
      }
    })();
  }

  return {
    id,
    followScrollEnd: true,
    contentWidth: 760,
    start(send) {
      emit = send;
      publish('root');
      const resume = startup?.resume?.();
      const choice = startup?.choices.find(candidate => candidate.id === resume);
      if (choice) void choose(choice);
    },
    onLocaleChange: () => publish(),
    onAction(req) {
      if (req.action === 'focus') {
        focus = req.target;
        publish();
      } else if (req.target === 'composer' && req.action === 'setValue') {
        draft = req.data ?? '';
        publish();
      } else if (picker && req.target === 'model-search' && req.action === 'setValue') {
        picker.query = req.data ?? '';
        picker.page = 0;
        publish();
      } else if (req.action === 'click') {
        if (picker) {
          if (req.target === 'model-back') picker = undefined;
          else if (req.target === 'model-prev') picker.page = Math.max(0, picker.page - 1);
          else if (req.target === 'model-next') picker.page = Math.min(picker.page + 1, Math.max(0, Math.ceil(matchingModels().length / modelsPerPage) - 1));
          else {
            const index = /^model-(\d+)$/.exec(req.target);
            const model = index && matchingModels().slice(picker.page * modelsPerPage, (picker.page + 1) * modelsPerPage)[Number(index[1])];
            if (model) startProvider(picker.choice, picker.options.select(model.id));
          }
          publish();
        } else if (!provider) {
          if (req.target === 'cancel-connect') {
            connecting?.abort();
            connecting = undefined;
            publish();
          } else {
            const choice = startup?.choices.find(candidate => req.target === 'choose-' + candidate.id);
            if (choice) void choose(choice);
          }
        } else if (req.target === 'change-provider' && startup) {
          pending?.controller.abort();
          pending = null;
          provider.close?.();
          provider = undefined;
          outcome = null;
          publish();
        } else if (req.target === 'stop' && pending) {
          pending.controller.abort();
          finish(pending, 'stopped');
        } else if (req.target === 'reset') {
          pending?.controller.abort();
          pending = null;
          messages = [];
          draft = '';
          outcome = null;
          focus = 'composer';
          save();
          publish();
        } else if (!pending && (req.target === 'send' || req.target === 'composer') && draft.trim()) {
          messages.push({ role: 'user', content: draft.trim() });
          draft = '';
          save();
          requestReply();
        } else if (req.target === 'retry' && canRetry()) {
          requestReply();
        }
      }
    },
    stop() {
      const run = pending;
      pending = null;
      run?.controller.abort();
      connecting?.abort();
      connecting = undefined;
      provider?.close?.();
    },
  };
}

export function createChatManifest(provider: ChatProvider = localChatProvider, startup?: ChatStartup): AppManifest {
  return {
    id: 'chat',
    title: 'Chat',
    description: 'エージェントとの会話',
    kind: 'js',
    capabilities: ['storage'],
    multiInstance: false,
    humanOnly: true,
    create: (id, services) => createChat(id, services.storage, provider, startup),
  };
}
