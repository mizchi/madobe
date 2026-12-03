import { text as tr } from '../locale.ts';
import type { ActionRequest, NodeId, TreeUpdate } from '../protocol.ts';
import type { App } from './app.ts';

export function createSettingsApp(opts: { id?: string } = {}): App {
  const appId = opts.id ?? 'settings';
  let emit: (u: TreeUpdate) => void = () => {};
  let compact = false;
  let telemetry = false;
  let status: [string, string] | undefined;
  let focus: NodeId | null = null;

  const publish = (root?: string) =>
    emit({
      t: 'tree-update',
      app: appId,
      root,
      focus,
      nodes: [
        { id: 'root', role: 'x-window', label: 'Settings', children: ['title', 'compact', 'telemetry', 'reset', 'status'] },
        { id: 'title', role: 'heading', label: tr('設定', "Settings") },
        { id: 'compact', role: 'switch', label: tr('コンパクト表示', "Compact view"), checked: compact, actions: ['click', 'focus'] },
        { id: 'telemetry', role: 'switch', label: tr('利用状況を送信', "Send usage data"), checked: telemetry, sensitive: true, actions: ['click', 'focus'] },
        { id: 'reset', role: 'button', label: tr('全データを削除', "Delete all data"), sensitive: true, actions: ['click', 'focus'] },
        { id: 'status', role: 'paragraph', label: status ? tr(...status) : tr('変更はまだありません', "No changes yet") },
      ],
    });

  return {
    id: appId,
    start(e) {
      emit = e;
      publish('root');
    },
    onLocaleChange: () => publish(),
    onAction(req: ActionRequest) {
      if (req.action === 'focus') focus = req.target;
      else if (req.target === 'compact') compact = !compact;
      else if (req.target === 'telemetry') {
        telemetry = !telemetry;
        status = [`利用状況の送信を${telemetry ? 'オン' : 'オフ'}にしました (${req.by})`,
          `Usage reporting turned ${telemetry ? 'on' : 'off'} (${req.by})`];
      } else if (req.target === 'reset') {
        // アプリ自身も actor を見て判断できる: 破壊的操作は承認済みでも agent からは受けない
        status = req.by === 'agent'
          ? ['エージェントからの全削除は拒否しました', 'The agent’s deletion request was denied.']
          : ['全データを削除しました (デモ)', 'All data deleted (demo).'];
      }
      publish();
    },
  };
}
