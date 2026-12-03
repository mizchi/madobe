import type { Platform } from '../platform/platform.ts';
import type { LayoutOp, Shell, Step } from '../shell.ts';
import { leaves } from '../tiling.ts';

export type GuestUiRequest = (args: string[]) => unknown;
type Workspace = 'personal' | 'agent';

export interface GuestUiFrame extends HTMLIFrameElement {
  madobeUiRequest?: GuestUiRequest;
}

export function guestUiBridge(platform: Platform, visibleWorkspace: () => Workspace) {
  let enabled = false;
  const proposals = new Map<string, { shell: Shell; id: string }>();

  function propose(shell: Shell, workspace: Workspace, intent: string, step: Step) {
    for (const [key, pending] of proposals) {
      if (proposals.size < 128) break;
      if (!pending.shell.proposals.some(p => p.id === pending.id && p.status === 'pending')) proposals.delete(key);
    }
    const count = shell.proposals.filter(p => p.status === 'pending' && proposals.has(workspace + ':' + p.id)).length;
    if (count >= 8) throw new Error('Too many pending guest proposals');
    const result = shell.propose('Linux · ' + intent, [step]);
    if (!result.ok) throw new Error(result.errors.join(' / '));
    const { id, status, sensitive } = result.proposal;
    proposals.set(workspace + ':' + id, { shell, id });
    return { id, status, sensitive };
  }

  function request(args: string[]) {
    if (!enabled) throw new Error('Enable Linux terminal access in the Madobe Control Center settings.');
    const explicit = args[0] === '--agent' || args[0] === '--personal';
    const workspace: Workspace = args[0] === '--agent' ? 'agent' : 'personal';
    const [command, ...operands] = explicit ? args.slice(1) : args;
    const [app, target, data] = operands;
    const shell = workspace === 'agent' ? platform.agentShell : platform.shell;
    const arity = (count: number) => {
      if (operands.length !== count || operands.slice(0, 2).some(value => !value)) throw new Error('Invalid arguments. See madobe-ui --help.');
    };
    const layout = (op: LayoutOp, intent: string) => {
      if (workspace === 'personal' || op.type === 'close') return propose(shell, workspace, intent, { kind: 'layout', op });
      const error = shell.applyLayout(op, 'agent');
      if (error) throw new Error(error);
      return { status: 'done' };
    };
    switch (command) {
      case 'windows': {
        arity(0);
        const current = shell.getLayout();
        const visible = new Set(current.zoomed ? [current.zoomed] : leaves(current.tiles));
        return {
          workspace, activeWorkspace: visibleWorkspace(),
          windows: shell.windows().map(w => ({
            id: w.id, title: w.title,
            focused: shell.focusedWindow === w.id,
            state: current.minimized.includes(w.id) ? 'minimized' : visible.has(w.id) ? 'visible' : 'hidden',
          })),
        };
      }
      case 'layout':
        arity(0);
        return shell.getLayout();
      case 'notifications':
        arity(0);
        return shell.getNotifications();
      case 'apps':
        arity(0);
        return platform.registry.list().filter(m => workspace === 'personal' || !m.humanOnly).map(m => ({ id: m.id, title: m.title }));
      case 'tree': {
        arity(1);
        const [tree] = shell.getTree(app);
        if (!tree) throw new Error('Window not found');
        return {
          ...tree,
          focus: shell.tree(app).focus,
          nodes: tree.nodes.map(n => {
            if (!n.sensitive && n.role !== 'log') return n;
            const { value: _value, operation: _operation, ...node } = n;
            return node;
          }),
        };
      }
      case 'click':
      case 'set': {
        arity(command === 'set' ? 3 : 2);
        const action = command === 'set' ? 'setValue' : 'click';
        if (data !== undefined && data.length > 4096) throw new Error('Action text is too long');
        const node = shell.windows().some(w => w.id === app) ? shell.tree(app).get(target) : undefined;
        if (!node || node.disabled || !node.actions?.includes(action)) throw new Error('Window or available action not found');
        const step = { app, target, action, data } as const;
        if (workspace === 'personal' || node.sensitive) return propose(shell, workspace, `${action} ${app}/${target}`, step);
        const entry = shell.dispatch({ ...step, by: 'agent' });
        if (entry.result === 'failed' || entry.result === 'denied') throw new Error(entry.reason ?? entry.result);
        return { status: entry.result === 'running' ? 'running' : 'done' };
      }
      case 'launch':
      case 'minimize':
      case 'restore':
      case 'close':
        arity(1);
        return layout({ type: command, app }, command + ' ' + app);
      case 'maximize':
        arity(1);
        return layout({ type: 'zoom', app }, command + ' ' + app);
      case 'unmaximize':
        arity(0);
        return layout({ type: 'zoom', app: null }, command);
      case 'arrange':
        arity(0);
        return layout({ type: 'equalize' }, command);
      case 'status': {
        arity(1);
        if (!proposals.has(workspace + ':' + app)) throw new Error('Guest proposal not found');
        const result = shell.proposals.find(p => p.id === app);
        if (!result) throw new Error('Guest proposal not found');
        return { id: result.id, status: result.status };
      }
      default:
        throw new Error('Unknown command. See madobe-ui --help.');
    }
  }

  return {
    request,
    enable(value: boolean) {
      enabled = value;
      if (!value) {
        for (const { shell, id } of proposals.values()) shell.reject(id);
      }
    },
  };
}
