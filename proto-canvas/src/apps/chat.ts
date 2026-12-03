import { text } from '../locale.ts';
import type { AppManifest, AppServices } from '../platform/types.ts';
import type { NodeId, SemanticNode, TreeUpdate } from '../protocol.ts';
import type { App } from './app.ts';
import { ChatProviderError, localChatProvider } from './chat-provider.ts';
import type { ChatMessage, ChatProvider, ChatProviderErrorCode } from './chat-provider.ts';

const historyKey = 'conversation.v1';
const buttonActions = ['click', 'focus'] as const;
type Outcome = 'failed' | 'stopped' | ChatProviderErrorCode;

function statusLabel(outcome: Outcome | null): string {
  switch (outcome) {
    case null: return text('応答中…', 'Responding…');
    case 'stopped': return text('応答を停止しました。', 'Response stopped.');
    case 'configuration': return text('Chat の設定を確認して Madobe を再起動してください。', 'Check the Chat configuration and restart Madobe.');
    case 'network': return text('モデルサーバーに接続できませんでした。', 'Could not connect to the model server.');
    case 'authentication': return text('モデルサーバーの認証に失敗しました。', 'The model server rejected authentication.');
    case 'busy': return text('モデルサーバーの利用上限に達しました。', 'The model server rate limit was reached.');
    case 'response': return text('モデルサーバーから応答を受け取れませんでした。', 'The model server did not return a complete reply.');
    case 'failed': return text('応答を受け取れませんでした。再試行できます。', 'Could not get a reply. You can retry.');
  }
}

function readHistory(storage: AppServices['storage']): ChatMessage[] {
  const saved = storage.get(historyKey);
  if (!saved.ok || !saved.value) return [];
  try {
    const parsed: unknown = JSON.parse(saved.value);
    if (Array.isArray(parsed) && parsed.every((message): message is ChatMessage =>
      message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')) return parsed;
  } catch { /* An unreadable conversation starts empty. */ }
  return [];
}

function createChat(id: string, storage: AppServices['storage'], provider: ChatProvider): App {
  let emit: (update: TreeUpdate) => void = () => {};
  let messages = readHistory(storage);
  let draft = '';
  let focus: NodeId | null = 'composer';
  let visibleIds = new Set<NodeId>();
  let pending: { controller: AbortController; reply: string } | null = null;
  let outcome: Outcome | null = null;

  const save = () => storage.set(historyKey, JSON.stringify(messages));
  const canRetry = () => !pending && messages.at(-1)?.role === 'user';
  const publish = (root?: NodeId) => {
    const shown: ChatMessage[] = pending ? [...messages, { role: 'assistant', content: pending.reply }] : messages;
    const controls = pending ? ['stop'] : canRetry() && !draft.trim() ? ['retry'] : ['send'];
    const nodes: SemanticNode[] = [
      { id: 'root', role: 'x-window', label: 'Chat', children: ['header', 'history', ...(pending || outcome ? ['status'] : []), 'entry'] },
      { id: 'header', role: 'group', label: text('会話設定', 'Conversation controls'), children: ['provider', 'reset'] },
      { id: 'provider', role: 'heading', label: provider.label(), multiline: true },
      { id: 'reset', role: 'button', label: text('会話をリセット', 'Reset chat'), actions: [...buttonActions], disabled: !shown.length },
      { id: 'history', role: 'log', label: text('会話履歴', 'Conversation'), children: shown.length ? shown.map((_, index) => `message-${index}`) : ['empty'] },
      { id: 'entry', role: 'group', label: text('メッセージ作成', 'Compose'), children: ['composer', ...controls] },
      { id: 'composer', role: 'textbox', label: text('メッセージを入力', 'Type a message'), value: draft, actions: ['focus', 'setValue', 'click'] },
    ];
    if (!shown.length) nodes.push({ id: 'empty', role: 'paragraph', multiline: true, label: text(
      'メッセージを送って会話を始めましょう。', 'Send a message to start the conversation.',
    ) });
    for (const [index, message] of shown.entries()) {
      const key = `message-${index}`;
      nodes.push(
        { id: key, role: 'list', label: message.role === 'user' ? text('あなた', 'You') : text('エージェント', 'Agent'), children: [`${key}-name`, `${key}-body`] },
        { id: `${key}-name`, role: 'paragraph', label: message.role === 'user' ? text('あなた', 'You') : text('エージェント', 'Agent') },
        { id: `${key}-body`, role: 'paragraph', label: message.content, multiline: true },
      );
    }
    const action = controls[0];
    nodes.push({ id: action, role: 'button', label: action === 'stop' ? text('停止', 'Stop') : action === 'retry' ? text('再試行', 'Retry') : text('送信', 'Send'),
      actions: [...buttonActions], disabled: action === 'send' && !draft.trim() });
    if (pending || outcome) nodes.push({
      id: 'status', role: 'paragraph', multiline: true,
      label: statusLabel(outcome),
      operation: { state: pending ? 'running' : outcome === 'stopped' ? 'ready' : 'failed', code: outcome ?? undefined },
    });
    const nextIds = new Set(nodes.map(node => node.id));
    if (focus && !nextIds.has(focus)) focus = 'composer';
    emit({ t: 'tree-update', app: id, root, focus, nodes, remove: [...visibleIds].filter(node => !nextIds.has(node)) });
    visibleIds = nextIds;
  };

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
    const run = { controller: new AbortController(), reply: '' };
    pending = run;
    outcome = null;
    focus = 'composer';
    const snapshot = messages.map(message => ({ ...message }));
    publish();
    void (async () => {
      try {
        for await (const delta of provider.stream({ messages: snapshot, signal: run.controller.signal })) {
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
    },
    onLocaleChange: () => publish(),
    onAction(req) {
      if (req.action === 'focus') {
        focus = req.target;
        publish();
      } else if (req.target === 'composer' && req.action === 'setValue') {
        draft = req.data ?? '';
        publish();
      } else if (req.action === 'click') {
        if (req.target === 'stop' && pending) {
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
    },
  };
}

export function createChatManifest(provider: ChatProvider = localChatProvider): AppManifest {
  return {
    id: 'chat',
    title: 'Chat',
    description: 'エージェントとの会話',
    kind: 'js',
    capabilities: ['storage'],
    multiInstance: false,
    humanOnly: true,
    create: (id, services) => createChat(id, services.storage, provider),
  };
}
