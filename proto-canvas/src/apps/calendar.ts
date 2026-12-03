import { text as tr, desktopLocale } from '../locale.ts';
// カレンダー: プラットフォームのアプリの例。月の表は ARIA の table / row / columnheader / cell で出す。
// - 日のセルは click で選ぶ (selected)。予定のある日は「•」が付く
// - 予定はアプリの保存領域 (storage)。今日の予定があれば、開いたときに通知する (notifications)
// - 予定の削除は sensitive: agent からは毎回、人の承認が要る
import type { AppManifest, AppServices } from '../platform/types.ts';
import type { ActionRequest, NodeId, SemanticNode, TreeUpdate } from '../protocol.ts';
import type { App } from './app.ts';

const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
const pad = (n: number) => String(n).padStart(2, '0');
export const dateKey = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`;

/** 月の格子: 週ごとに 7 日 (前後の月の日は 0) */
export function monthGrid(year: number, month: number): number[][] {
  const first = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const cells = [...Array(first).fill(0), ...Array.from({ length: days }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(0);
  return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));
}

export function createCalendarApp(opts: { id?: string; services?: AppServices; now?: () => Date } = {}): App {
  const appId = opts.id ?? 'calendar';
  const sv = opts.services;
  const now = opts.now ?? (() => new Date());
  const today = now();
  let year = today.getFullYear();
  let month = today.getMonth();
  let selected = today.getDate();
  let events: Record<string, string[]> = {};
  let draft = '';
  let status: [string, string] | undefined;
  let focus: NodeId | null = null;
  let sent = new Set<NodeId>();
  let emit: (u: TreeUpdate) => void = () => {};
  if (sv) {
    const r = sv.storage.get('events');
    if (r.ok && r.value) events = JSON.parse(r.value) as Record<string, string[]>;
    sv.storage.onChange((key) => {
      if (key !== 'events') return;
      const r2 = sv.storage.get('events');
      if (r2.ok) events = r2.value ? (JSON.parse(r2.value) as Record<string, string[]>) : {};
      publish();
    });
  }
  const save = () => sv?.storage.set('events', JSON.stringify(events));
  const selKey = () => dateKey(year, month, selected);

  const publish = (root?: string) => {
    const grid = monthGrid(year, month);
    const isToday = (d: number) => d === today.getDate() && month === today.getMonth() && year === today.getFullYear();
    const list = events[selKey()] ?? [];
    const weekday = new Date(year, month, selected).getDay();
    const wd = WEEK[weekday];
    const monthLabel = new Intl.DateTimeFormat(desktopLocale(), { year: 'numeric', month: 'long' }).format(new Date(year, month, 1));
    const dateLabel = new Intl.DateTimeFormat(desktopLocale(), { month: 'short', day: 'numeric', weekday: 'short' }).format(new Date(year, month, selected));
    const count = Object.values(events).reduce((sum, day) => sum + day.length, 0);
    const nodes: SemanticNode[] = [
      { id: 'root', role: 'x-window', label: appId === 'calendar' ? 'Calendar' : `Calendar (${appId})`, children: ['title', 'nav', 'grid', 'dayTitle', 'events', 'entry', 'status'] },
      { id: 'title', role: 'heading', label: monthLabel },
      { id: 'nav', role: 'group', label: tr('月の移動', "Month navigation"), children: ['prev', 'today', 'next'] },
      { id: 'prev', role: 'button', label: tr('前の月', "Previous month"), actions: ['click', 'focus'] },
      { id: 'today', role: 'button', label: tr('今日', "Today"), actions: ['click', 'focus'] },
      { id: 'next', role: 'button', label: tr('次の月', "Next month"), actions: ['click', 'focus'] },
      { id: 'grid', role: 'table', label: monthLabel, children: ['head', ...grid.map((_, w) => `w${w}`)] },
      { id: 'head', role: 'row', children: WEEK.map((_, i) => `h${i}`) },
      ...WEEK.map((d, i): SemanticNode => ({ id: `h${i}`, role: 'columnheader', label: tr(d, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][i]) })),
    ];
    grid.forEach((week, w) => {
      nodes.push({ id: `w${w}`, role: 'row', children: week.map((_, i) => `c${w}-${i}`) });
      week.forEach((d, i) => {
        const id = `c${w}-${i}`;
        if (!d) nodes.push({ id, role: 'cell', label: '' });
        else {
          const has = (events[dateKey(year, month, d)] ?? []).length > 0;
          // 日付と、予定があれば「•」(セルは等幅なので、名前を長くすると表全体が広がる)
          nodes.push({ id, role: 'cell', label: `${d}${has ? '•' : ''}`, selected: d === selected, actions: ['click', 'focus'] });
        }
      });
    });
    nodes.push(
      { id: 'dayTitle', role: 'heading', label: tr(`${month + 1}月${selected}日 (${wd})${isToday(selected) ? ' 今日' : ''} の予定`, isToday(selected) ? `Today · ${dateLabel}` : dateLabel) },
      { id: 'events', role: 'list', label: tr('予定', "Events"), children: list.length ? list.map((_, i) => `e${i}`) : ['none'] },
    );
    if (!list.length) nodes.push({ id: 'none', role: 'paragraph', label: tr('予定はない', "No events") });
    list.forEach((t, i) => {
      nodes.push(
        { id: `e${i}`, role: 'listitem', label: t, children: [`e${i}t`, `e${i}x`] },
        { id: `e${i}t`, role: 'paragraph', label: t },
        { id: `e${i}x`, role: 'button', label: tr('削除', "Delete"), sensitive: true, actions: ['click', 'focus'] },
      );
    });
    nodes.push(
      { id: 'entry', role: 'group', label: tr('予定を追加', "Add event"), children: ['input', 'add'] },
      // Enter (click) でも追加できる
      { id: 'input', role: 'textbox', label: tr('新しい予定', "New event"), value: draft, actions: ['focus', 'setValue', 'replaceSelectedText', 'click'] },
      { id: 'add', role: 'button', label: tr('追加', "Add"), actions: ['click', 'focus'] },
      { id: 'status', role: 'paragraph', label: status ? tr(...status) : tr(`${count} 件の予定`, `${count} events`) },
    );
    const ids = new Set(nodes.map((n) => n.id));
    const remove = [...sent].filter((id) => !ids.has(id));
    sent = ids;
    emit({ t: 'tree-update', app: appId, root, focus, nodes, remove });
  };

  const move = (delta: number) => {
    const d = new Date(year, month + delta, 1);
    year = d.getFullYear();
    month = d.getMonth();
    selected = Math.min(selected, new Date(year, month + 1, 0).getDate());
  };

  return {
    id: appId,
    start(e) {
      emit = e;
      publish('root');
      const t = events[dateKey(today.getFullYear(), today.getMonth(), today.getDate())] ?? [];
      if (sv && t.length) sv.notify('Calendar', tr(`今日の予定 ${t.length} 件: ${t.join(' / ')}`, `Today’s events (${t.length}): ${t.join(' / ')}`));
    },
    onLocaleChange: () => publish(),
    onAction(req: ActionRequest) {
      const t = req.target;
      if (req.action === 'focus') focus = t;
      else if (t === 'input' && req.action === 'setValue') draft = req.data ?? '';
      else if (t === 'input' && req.action === 'replaceSelectedText') draft += req.data ?? '';
      else if ((t === 'add' || t === 'input') && req.action === 'click') {
        const text = draft.trim();
        if (text) {
          (events[selKey()] ??= []).push(text);
          save();
          status = [`${month + 1}月${selected}日に「${text}」を追加した${req.by === 'agent' ? ' (agent)' : ''}`,
            `Added “${text}” on ${selKey()}${req.by === 'agent' ? ' (agent)' : ''}`];
        }
        draft = '';
      } else if (t === 'prev') move(-1);
      else if (t === 'next') move(1);
      else if (t === 'today') {
        const n = now();
        year = n.getFullYear();
        month = n.getMonth();
        selected = n.getDate();
      } else if (/^c\d+-\d$/.test(t)) {
        const [w, i] = t.slice(1).split('-').map(Number);
        const d = monthGrid(year, month)[w]?.[i];
        if (d) selected = d;
      } else if (/^e\d+x$/.test(t)) {
        const list = events[selKey()] ?? [];
        const i = Number(t.slice(1, -1));
        const [gone] = list.splice(i, 1);
        if (!list.length) delete events[selKey()];
        save();
        status = [`「${gone}」を削除した`, `Deleted “${gone}”`];
      }
      publish();
    },
  };
}

export interface CalendarEvent {
  date: string;
  title: string;
}

/** data:calendar.events の答え: 指定した月 (省略で全部) の予定。窓を開いていなくても、保存領域から読む */
export function calendarEvents(services: AppServices, args: { year?: number; month?: number }): CalendarEvent[] {
  const r = services.storage.get('events');
  const events = r.ok && r.value ? (JSON.parse(r.value) as Record<string, string[]>) : {};
  const prefix = typeof args.year === 'number' && typeof args.month === 'number' ? `${args.year}-${pad(args.month + 1)}-` : '';
  return Object.keys(events)
    .filter((d) => d.startsWith(prefix))
    .sort()
    .flatMap((date) => events[date].map((title) => ({ date, title })));
}

/** 依頼 calendar.add-event の引数を確かめる (日付は実在する YYYY-MM-DD、題名は 1..100 文字で制御文字なし) */
export function parseAddEvent(args: Record<string, unknown>): { date: string; title: string } | null {
  const { date, title } = args;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  if (typeof title !== 'string') return null;
  const t = title.trim();
  // eslint-disable-next-line no-control-regex
  if (!t || [...t].length > 100 || /[\u0000-\u001f\u007f]/.test(t)) return null;
  return { date, title: t };
}

export const calendarManifest: AppManifest = {
  id: 'calendar',
  title: 'Calendar',
  description: '月の予定。予定を保存し、今日の予定を通知する',
  kind: 'js',
  capabilities: ['storage', 'notifications'],
  multiInstance: false,
  create: (id, services) => createCalendarApp({ id, services }),
  provides: { 'calendar.events': { description: '月の予定 (日付と題名。読み取りだけ)' } },
  provide: (topic, args, services) => (topic === 'calendar.events' ? calendarEvents(services, args as { year?: number; month?: number }) : null),
  handles: { 'calendar.add-event': { description: '予定を追加する (日付と題名)' } },
  // 人に見せる説明は、受ける側 (Calendar) が引数から作る
  describe: (topic, args) => {
    const e = topic === 'calendar.add-event' ? parseAddEvent(args) : null;
    return e ? `${e.date} に予定「${e.title}」を追加する` : null;
  },
  handle: (topic, args, services) => {
    const e = topic === 'calendar.add-event' ? parseAddEvent(args) : null;
    if (!e) return { ok: false, reason: 'invalid' };
    const r = services.storage.get('events');
    if (!r.ok) return r;
    const events = r.value ? (JSON.parse(r.value) as Record<string, string[]>) : {};
    events[e.date] = [...(events[e.date] ?? []), e.title];
    const w = services.storage.set('events', JSON.stringify(events));
    return w.ok ? { ok: true, value: e } : w;
  },
};
