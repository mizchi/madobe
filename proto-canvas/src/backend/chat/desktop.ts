import { appActions, desktopTools } from '../../apps/chat-tools.ts';
import type { RunDesktopTool, ToolResult } from '../../apps/chat-tools.ts';
import { appTitle, text } from '../../locale.ts';
import type { Platform } from '../../platform/platform.ts';
import type { ActionStep, LayoutOp, Step } from '../../shell.ts';
import { leaves } from '../../tiling.ts';

function toolError(en: string, ja: string): ToolResult {
  return { kind: 'error', error: text(ja, en) };
}

export function desktopChatTools(platform: () => Platform): RunDesktopTool {
  return (name, parameters, signal) => {
    signal.throwIfAborted();
    const schema = desktopTools.find(tool => tool.function.name === name)?.function.parameters;
    if (!schema || !parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      return toolError('Unknown tool or invalid arguments.', 'ツール名または引数が無効です。');
    }
    const args = parameters as Record<string, string>;
    if (schema.required.some(key => !Object.hasOwn(args, key) || !args[key]) || Object.entries(args).some(([key, value]) => {
      const property = Object.hasOwn(schema.properties, key) && schema.properties[key];
      return !property || typeof value !== 'string' || value.length > (key === 'value' ? 4096 : 256) ||
        (property.enum !== undefined && !property.enum.includes(value));
    })) return toolError('Invalid tool arguments.', 'ツールの引数が無効です。');

    const { shell, registry } = platform();
    const windows = shell.windows();
    const window = windows.find(item => item.id === args.window);
    const title = (id: string) => appTitle(registry.appOf(id) ?? id, windows.find(item => item.id === id)?.title ?? registry.title(id));
    const propose = (steps: Step[], summary: string): ToolResult => {
      const result = shell.propose('Chat · ' + summary, steps);
      if (!result.ok) return { kind: 'error', error: result.errors.join(' / ') };
      return { kind: 'proposal', id: result.proposal.id, status: result.proposal.status, summary };
    };
    const layout = (op: LayoutOp, summary: string) => propose([{ kind: 'layout', op }], summary);

    if (name === 'list_windows') {
      const { tiles, minimized, zoomed } = shell.getLayout();
      const visible = new Set(zoomed ? [zoomed] : leaves(tiles));
      return { kind: 'data', value: {
        windows: windows.map(({ id }) => ({ id, title: title(id), state: minimized.includes(id) ? 'minimized' : visible.has(id) ? 'visible' : 'hidden' })),
        tiles, zoomed,
        apps: registry.list().filter(app => app.id !== 'chat' && registry.has(app.id)).map(app => ({ id: app.id, title: appTitle(app.id, app.title) })),
      } };
    }

    if (name === 'launch_app') {
      if (args.app === 'chat' || !registry.list().some(app => app.id === args.app)) {
        return toolError('App is unavailable.', '起動できるアプリがありません。');
      }
      const app = appTitle(args.app, registry.title(args.app));
      return layout({ type: 'launch', app: args.app }, text(`${app}を開く`, `Open ${app}`));
    }

    if (name === 'arrange_tiles') {
      const { placement, target } = args;
      if (placement === 'equalize' && !window && !args.window && !target) {
        return layout({ type: 'equalize' }, text('タイルの大きさを揃える', 'Equalize tile sizes'));
      }
      if (!window || target === window.id || (target && !windows.some(item => item.id === target))) {
        return toolError('Use two distinct open window IDs, or omit the target for an outer edge.', '開いている別々の窓を指定してください。外周に移動する場合は移動先の窓を省略できます。');
      }
      const label = title(window.id);
      if ((placement === 'swap' || placement === 'tab') && target) {
        const other = title(target);
        const summary = placement === 'swap' ? text(`${label}と${other}を入れ替える`, `Swap ${label} and ${other}`)
          : text(`${label}と${other}をタブにまとめる`, `Group ${label} and ${other} as tabs`);
        return layout({ type: 'move', app: window.id, drop: { kind: placement, target } }, summary);
      }
      if (placement === 'left' || placement === 'right' || placement === 'top' || placement === 'bottom') {
        const edge = { left: '左', right: '右', top: '上', bottom: '下' }[placement];
        return layout({ type: 'move', app: window.id, drop: { kind: 'split', edge: placement, target: target || null } },
          text(`${label}を${target ? title(target) + 'の' : '作業領域の'}${edge}に移動`, `Move ${label} to the ${placement} of ${target ? title(target) : 'the workspace'}`));
      }
      return toolError('Invalid tile placement or missing target.', '配置方法または移動先の窓を確認してください。');
    }

    if (!window || registry.appOf(window.id) === 'chat' || window.id === 'chat') {
      return toolError('Choose an open app other than Chat.', 'Chat 以外の開いているアプリを指定してください。');
    }
    const tree = shell.tree(window.id);
    if (name === 'inspect_app') {
      const query = args.query?.toLowerCase().trim();
      const controls = tree.walk().flatMap(node => {
        const actions = appActions.filter(action => node.actions?.includes(action));
        if (!actions.length) return [];
        return [{ id: node.id, role: node.role, label: node.label?.slice(0, 160), actions,
          checked: node.checked, disabled: node.disabled, sensitive: node.sensitive }];
      });
      const matches = query ? controls.filter(control => control.label?.toLowerCase().includes(query) || control.id.toLowerCase().includes(query)) : controls;
      const shown = matches.length ? matches : controls;
      return { kind: 'data', value: { window: window.id, title: title(window.id), controls: shown.slice(0, 60),
        ...(query && !matches.length && { note: 'No direct match. Use the returned controls to find the exact ID.' }),
        ...(shown.length > 60 && { remaining: shown.length - 60 }) } };
    }

    const action = appActions.find(candidate => candidate === args.action);
    const control = tree.get(args.target);
    if (!action || !control?.actions?.includes(action) || control.disabled ||
        (action === 'setValue' ? args.value === undefined : args.value !== undefined || args.then_click !== undefined)) {
      return toolError('The control or action is unavailable. Use inspect_app to find an exact control ID and available action.',
        'その操作を実行できる項目がありません。inspect_app で項目の ID と操作を確認してください。');
    }
    const steps: ActionStep[] = [{ app: window.id, target: control.id, action, ...(args.value !== undefined && { data: args.value }) }];
    const labels = [control.label || control.id];
    if (args.then_click !== undefined) {
      const button = tree.get(args.then_click);
      if (!button || button.id === control.id || !button.actions?.includes('click')) {
        return toolError('The submit control is unavailable.', '入力後に押す項目がありません。');
      }
      steps.push({ app: window.id, target: button.id, action: 'click' });
      labels.push(button.label || button.id);
    }
    return propose(steps, title(window.id) + ' › ' + labels.join(' → '));
  };
}
