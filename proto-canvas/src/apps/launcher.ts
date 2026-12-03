import { text as tr, appTitle } from '../locale.ts';
// ランチャー: インストール済みのアプリを開くシステムのアプリ。これ自体も、意味ツリーを出すだけの普通のアプリ。
import type { AppManifest } from '../platform/types.ts';
import type { ActionRequest, NodeId, SemanticNode, TreeUpdate } from '../protocol.ts';
import type { App } from './app.ts';
import type { AppServices } from '../platform/types.ts';

export function createLauncherApp(id: string, services: AppServices): App {
  let emit: (u: TreeUpdate) => void = () => {};
  let focus: NodeId | null = 'query';
  let query = '';
  let matches: string[] = [];
  let status = '';
  let sent = new Set<string>();
  const publish = (root?: string) => {
    const r = services.apps.list();
    const needle = query.normalize('NFKC').trim().toLowerCase();
    const apps = r.ok ? r.value.filter(a => (a.id + ' ' + a.title + ' ' + appTitle(a.id, a.title)).normalize('NFKC').toLowerCase().includes(needle)) : [];
    matches = apps.map(a => a.id);
    const nodes: SemanticNode[] = [
      { id: 'root', role: 'x-window', label: tr('アプリ', "Apps"), children: ['title', 'query', 'list', 'status'] },
      { id: 'title', role: 'heading', label: tr('アプリを開く', "Open app") },
      { id: 'query', role: 'textbox', label: tr('アプリを検索', "Search apps"), value: query, actions: ['focus', 'setValue', 'click'] },
      { id: 'list', role: 'list', label: tr('インストール済み', "Installed"), children: apps.map((a) => `open-${a.id}`) },
      ...apps.map((a): SemanticNode => ({ id: `open-${a.id}`, role: 'button', label: tr(`${a.title} を開く`, `Open ${appTitle(a.id, a.title)}`), actions: ['click', 'focus'] })),
      { id: 'status', role: 'paragraph', label: status || (r.ok ? tr(`${apps.length} 個のアプリ`, `${apps.length} apps`) : tr('アプリの一覧を読めない', "Could not load apps")) },
    ];
    const ids = new Set(nodes.map((n) => n.id));
    const remove = [...sent].filter((x) => !ids.has(x));
    sent = ids;
    emit({ t: 'tree-update', app: id, root, focus, nodes, remove });
  };
  return {
    id,
    start(e) {
      emit = e;
      publish('root');
    },
    onLocaleChange: () => publish(),
    onAction(req: ActionRequest) {
      if (req.action === 'focus') focus = req.target;
      else if (req.action === 'setValue' && req.target === 'query') {
        query = req.data ?? '';
        status = '';
      } else if (req.action === 'click') {
        const app = req.target === 'query' ? matches[0] : req.target.slice('open-'.length);
        if (!app || !matches.includes(app)) return;
        const r = services.apps.launch(app);
        status = r.ok ? tr(`${app} を開いた`, `Opened ${app}`) : tr(`${app} を開けない (${r.reason})`, `Could not open ${app} (${r.reason})`);
      }
      publish();
    },
  };
}

export const launcherManifest: AppManifest = {
  id: 'launcher',
  title: 'アプリ',
  description: 'インストール済みのアプリを開く',
  kind: 'js',
  capabilities: ['apps.launch'],
  multiInstance: false,
  system: true,
  create: (id, services) => createLauncherApp(id, services),
};
