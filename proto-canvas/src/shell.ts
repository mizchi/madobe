// Shell: 入力の振り分け (actor 付き)、ポリシー、提案と承認、タイル配置、描画のまとめ。DOM に依存しない。
import type { App } from './apps/app.ts';
import { TextEditor } from './text-edit.ts';
import { positionInText, selectedRanges } from './text-selection.ts';
import type { ReadSelection } from './text-selection.ts';
import { TemplateCache } from './cache.ts';
import type { Storage } from './cache.ts';
import { defaultTemplate } from './catalog.ts';
import { expandTree } from './expand.ts';
import type { ExpandIssue, TemplateSource, ViewNode } from './expand.ts';
import { M, layout } from './layout.ts';
import type { LaidOut, Overflow } from './layout.ts';
import type { ActionName, ActionOutcome, ActionRequest, Actor, AppId, DrawOp, ImeFromHost, ImeToHost, Measure, NodeId, Rect, SemanticNode, TreeUpdate } from './protocol.ts';
import { AnimatedRect, PREVIEW_SPRING, Spring, TILE_SPRING } from './anim.ts';
import { text } from './locale.ts';
import { groupNotifications } from './notifications.ts';
import type { DesktopNotification, NotificationCenterSnapshot } from './notifications.ts';
import { paint } from './render.ts';
import type { HitRegion, SelectableText } from './render.ts';
import { signature } from './signature.ts';
import { SemanticTree } from './tree.ts';
import { activateTab, addToLargest, allApps, applyDrop, computeRects, describeDrop, equalize, groupOf, hitDrop, leaf, leaves, neighbor, removeApp, setRatio } from './tiling.ts';
import type { Divider, Drop, Edge, TileNode } from './tiling.ts';
import { defaultWindowSize, fitWindow, resizeEdge, resizeWindow, vacantWindowSlot, RESIZE_BORDER } from './window-placement.ts';
import type { ResizeEdge, WindowPlacement, WindowSize } from './window-placement.ts';

/** アプリへの操作 */
export interface ActionStep {
  kind?: 'action';
  app: AppId;
  target: NodeId;
  action: ActionName;
  data?: string;
}

/** レイアウトの操作 (agent は人のドラッグを真似ず、意味のある操作として提案する) */
export type LayoutOp =
  | { type: 'move'; app: AppId; drop: Exclude<Drop, { kind: 'minimize' }> }
  | { type: 'zoom'; app: AppId | null }
  | { type: 'minimize'; app: AppId }
  | { type: 'restore'; app: AppId }
  | { type: 'equalize' }
  /** インストール済みのアプリを新しい窓で開く (窓の工場が要る) */
  | { type: 'launch'; app: string }
  /** 窓を閉じる */
  | { type: 'close'; app: AppId };

/** 窓を作る工場。shell はインストール済みのアプリを知らないので、プラットフォームが差し込む */
export interface WindowFactory {
  /** 次に開く窓の id (提案のプレビューにも使う) */
  nextId(appId: string): AppId;
  create(appId: string, windowId: AppId): App;
  has(appId: string): boolean;
  title(appId: string): string;
}

export interface LayoutStep {
  kind: 'layout';
  op: LayoutOp;
}

export type Step = ActionStep | LayoutStep;
export const isLayoutStep = (s: Step): s is LayoutStep => s.kind === 'layout';

interface LayoutState {
  tiles: TileNode;
  minimized: AppId[];
  zoomed: AppId | null;
  placements?: WindowPlacement[];
}

export interface Proposal {
  id: string;
  intent: string;
  steps: Step[];
  /** stale: 提案のあとに前提が変わったので実行しなかった */
  status: 'pending' | 'approved' | 'running' | 'rejected' | 'done' | 'failed' | 'stale';
  /** sensitive なノードに触れる (自動承認しない) */
  sensitive: boolean;
  /** 提案した時点の前提。承認するときに 1 つでも変わっていたら実行しない */
  preconditions: { app: AppId; target: NodeId; state: NodeState }[];
  /** レイアウトの手順を含むとき、提案した時点の配置 */
  layoutBefore?: string;
}

/** 前提として比べるノードの状態 (操作の意味を左右するもの) */
type NodeState = Pick<SemanticNode, 'role' | 'label' | 'value' | 'checked' | 'disabled' | 'sensitive'>;
const nodeState = (n: SemanticNode): NodeState => ({ role: n.role, label: n.label, value: n.value, checked: n.checked, disabled: n.disabled, sensitive: n.sensitive });

interface AuditChange {
  target: NodeId;
  before?: string;
  after?: string;
}

function activityStates(tree: SemanticTree): Map<NodeId, string> {
  const clip = (value: string) => value.length > 200 ? value.slice(0, 200) + '…' : value;
  return new Map(tree.walk().map(n => {
    const value = n.sensitive ? '[redacted]' : n.value;
    return [n.id, [n.label, value ? clip(value) : undefined, n.checked === undefined ? undefined : String(n.checked)]
      .filter(part => part !== undefined).join(' · ') || n.role];
  }));
}

export interface AuditEntry {
  at: number;
  by: Actor;
  app: AppId;
  target: NodeId;
  action: ActionName | 'layout';
  data?: string;
  proposal?: string;
  result: 'ok' | 'denied' | 'running' | 'failed';
  outcome?: ActionOutcome;
  reason?: string;
  windowTitle?: string;
  changes?: AuditChange[];
  layoutChange?: { before: LayoutState; after: LayoutState };
}

export interface WindowInfo {
  app: AppId;
  title: string;
  tile: Rect;
  /** Visible client area below the title bar, in CSS pixels. */
  content: Rect | null;
  minWidth: number;
  overflow: Overflow[];
  issues: ExpandIssue[];
}

export interface Frame {
  ops: DrawOp[];
  ime: ImeToHost;
  windows: WindowInfo[];
  /** まだ動いている (次のフレームを要求する) */
  animating: boolean;
  cursor: 'default' | 'grab' | 'grabbing' | 'col-resize' | 'row-resize' | 'nwse-resize' | 'nesw-resize' | 'pointer' | 'not-allowed' | 'text';
  /** Shell surfaces painted above the windows, in desktop coordinates. */
  overlays: Rect[];
  textAreas: { app: AppId; node: SemanticNode; rect: Rect }[];
  /** この時刻 (frame の now と同じ時計) に次のフレームが要る (通知が消え始めるときなど)。animating でないときだけ見る */
  wakeAt?: number;
}

/** 通知を画面に出しておく時間 (ms)。過ぎてもパネルの一覧には残る */
export const NOTICE_MS = 6000;
const NOTICE_FADE_IN = 150;
const NOTICE_FADE_OUT = 300;
const NOTICE_W = 320;
const NOTICE_MAX = 3;

/** 窓のドラッグ中の状態 */
export interface WindowDrag {
  app: AppId;
  x: number;
  y: number;
  /** しきい値 (5px) を超えて動いたら true */
  active: boolean;
  drop: Drop | null;
  /** 最小幅を下回る分割は受け付けない */
  valid: boolean;
  reason: string;
  label: string;
}

interface PlacementDrag {
  app: AppId;
  from: Rect;
  rect: Rect;
  x: number;
  y: number;
  edge?: ResizeEdge;
  fromMaximized: boolean;
  attachedRect?: Rect;
  snap: { kind: 'maximize' } | { kind: 'space'; rect: Rect } | null;
  active: boolean;
}

interface Win {
  app: App;
  tree: SemanticTree;
}

interface TitleButton {
  app: AppId;
  op: LayoutOp | { type: 'toggle-floating' };
  rect: Rect;
}

const TITLE_H = 30;
const GAP = 8;
const TOP_SNAP_EDGE = 12;

const nearCenter = (point: number, start: number, span: number, fraction: number) =>
  Math.abs(point - start - span / 2) <= span * fraction / 2;

export class Shell {
  readonly cache: TemplateCache;
  readonly audit: AuditEntry[] = [];
  private lastArrangement?: { before: LayoutState; after: string; focus?: AppId };
  private completedAction = new WeakMap<AuditEntry, Promise<void>>();
  readonly proposals: Proposal[] = [];
  /**
   * autoApproveSafe: sensitive でない提案は自動で承認する。
   * agentDirect: agent はこの shell の窓を提案なしで直接操作できる (agent のワークスペース)。sensitive なノードは今まで通り承認が要る
   */
  policy = { autoApproveSafe: false, agentDirect: false };
  /** 画面の右下に出す札 (agent のワークスペースなど) */
  badge: string | null = null;
  /** 通知 (プラットフォームが差し込む)。窓より上の、アプリが描けない層に出す */
  notices: () => DesktopNotification[] = () => [];
  /** 人が通知を閉じたとき */
  onDismissNotice: (id: number) => void = () => {};
  onOpenNoticeGroup?: (app: string) => void;
  /** 通知を初めて描いた時刻 (2 つのワークスペースで同じ Map を共有し、切り替えで出し直さない) */
  noticeSeen = new Map<number, number>();
  /** Alt+1 / Alt+2 (ワークスペースの切り替え。プラットフォームが差し込む) */
  onWindowShown: (app: AppId) => void = () => {};
  onWorkspaceKey: (n: number) => void = () => {};
  /** タイルの分割ツリー */
  tiles: TileNode;
  /** ドックに入っている窓 (木から外れている) */
  minimized: AppId[] = [];
  /** 全体に広げている窓 */
  zoomed: AppId | null = null;
  /** overlay: 落とす先を青い矩形で示す / live: ほかの窓が実際に場所を空けて見せる */
  previewMode: 'overlay' | 'live' = 'overlay';
  /** false にするとアニメーションせず、すぐに目標の位置へ (テスト用) */
  animations = true;
  onChange: () => void = () => {};
  /** 窓の工場 (launch に要る) */
  factory: WindowFactory | null = null;
  /** 窓を閉じたとき (プラットフォームが後片付けに使う) */
  onWindowClosed: (id: AppId) => void = () => {};

  freePlacement = false;
  readonly floatingWindows = new Set<AppId>();
  /** Committed window rectangles, ordered back to front. Empty until the first manual placement. */
  placements: WindowPlacement[] = [];
  readonly normalWindowSizes = new Map<AppId, WindowSize>();
  private placementDrag: PlacementDrag | null = null;
  private windowStack: WindowInfo[] = [];
  private wins: Win[] = [];
  private titleButtons: TitleButton[] = [];
  private pressedTitleButton: TitleButton | null = null;
  private noticeRects: { id: number; rect: Rect; close: Rect; window: AppId; group?: string }[] = [];
  /** launch の提案のプレビューで使う、まだ無い窓の名前 */
  private pendingTitles = new Map<AppId, string>();
  private focusedWin = 0;
  private preedit = '';
  private preeditCursor?: number;
  private editor: { app: AppId; node: NodeId; text: TextEditor } | null = null;
  private selectingText = false;
  private editGeneration = 0;
  private hits: { app: AppId; hit: HitRegion }[] = [];
  private readHits: { app: AppId; block: SelectableText; visible: Rect }[] = [];
  private readSelection: ReadSelection | null = null;
  private selectingRead = false;
  private dividers: Divider[] = [];
  private dividerDrag: Divider | null = null;
  private drag: (WindowDrag & { sx: number; sy: number; fromTab: boolean; next: TileNode | null }) | null = null;
  private hover = { x: -1, y: -1 };
  private titles = new Map<AppId, Rect>();
  private tabRects: { app: AppId; rect: Rect }[] = [];
  private chips: { app: AppId; rect: Rect }[] = [];
  private size = { w: 0, h: 0 };
  private area: Rect = { x: 0, y: 0, w: 0, h: 0 };
  private minWidths = new Map<AppId, number>();
  private anims = new Map<AppId, AnimatedRect>();
  private leaving = new Map<AppId, { rect: AnimatedRect; alpha: Spring }>();
  private preview: { rect: AnimatedRect; alpha: Spring; valid: boolean; label: string } | null = null;
  private pill = new Spring(0, PREVIEW_SPRING);
  private lastNow = 0;
  private lastSize = '';
  private snapTiles = false;
  /** 窓ごとのスクロール量 (ばねで滑らかに動かす) と、その上限 */
  private scrolls = new Map<AppId, Spring>();
  private scrollMax = new Map<AppId, number>();
  private tileRects = new Map<AppId, Rect>();
  /** 次のフレームで、フォーカスした要素を見える位置まで送る */
  private revealFocus = false;
  private seq = 1;
  private measure: Measure;
  /** 端末の画面に最後に知らせた桁と行 (窓/ノード → "colsxrows") */
  private gridSent = new Map<string, string>();

  constructor(apps: App[], measure: Measure, storage: Storage) {
    this.measure = measure;
    this.cache = new TemplateCache(storage);
    for (const app of apps) {
      const w: Win = { app, tree: new SemanticTree() };
      this.wins.push(w);
      app.start((u) => this.receive(w, u));
    }
    const ids = apps.map((a) => a.id);
    // 既定: 左に 1 つ目、右を上下に分ける
    this.tiles =
      ids.length >= 3
        ? { kind: 'split', dir: 'row', ratio: 0.5, a: leaf(ids[0]), b: { kind: 'split', dir: 'column', ratio: 0.5, a: leaf(ids[1]), b: leaf(ids[2]) } }
        : ids.length === 2
          ? { kind: 'split', dir: 'row', ratio: 0.5, a: leaf(ids[0]), b: leaf(ids[1]) }
          : leaf(ids[0]);
    // 4 つ目以降は、一番大きいペーンを分けて足す (初期の画面の大きさは仮に 1400x800)
    for (const id of ids.slice(3)) this.tiles = addToLargest(this.tiles, id, { x: 0, y: 0, w: 1400, h: 800 }, GAP);
  }

  // ---- P1 ----
  private receive(w: Win, u: TreeUpdate) {
    if (u.app !== w.app.id) throw new Error(`app ${w.app.id} sent update as ${u.app}`);
    const selection = this.readSelection;
    const before = selection?.app === w.app.id ? [w.tree.get(selection.anchor.node), w.tree.get(selection.cursor.node)] : [];
    w.tree.apply(u);
    if (before.some(node => {
      const current = node && w.tree.get(node.id);
      return !current?.selectable || !current.label?.startsWith(node?.label ?? '');
    })) this.clearReadSelection();
    if (this.editor?.app === w.app.id) {
      const field = w.tree.get(this.editor.node);
      if (w.tree.focus !== this.editor.node || field?.role !== 'textbox') this.clearEditor();
      else if (this.editor.text.receive(field.value ?? '')) {
        // A programmatic replacement ends the old IME session.
        this.preedit = '';
        this.editGeneration++;
      }
    }
    this.onChange();
  }

  tree(app: AppId): SemanticTree {
    return this.win(app).tree;
  }

  private win(app: AppId): Win {
    const w = this.wins.find((x) => x.app.id === app);
    if (!w) throw new Error(`no app ${app}`);
    return w;
  }

  // ---- P2: すべての操作はここを通る ----
  dispatch(req: Omit<ActionRequest, 't'>): AuditEntry {
    const entry: AuditEntry = { at: Date.now(), by: req.by, app: req.app, target: req.target, action: req.action, data: req.data, proposal: req.proposal, result: 'ok' };
    const deny = (reason: string) => {
      entry.result = 'denied';
      entry.reason = reason;
      this.audit.push(entry);
      this.onChange();
      return entry;
    };
    const w = this.wins.find((x) => x.app.id === req.app);
    if (!w) return deny('no such app');
    if (req.by === 'agent') entry.windowTitle = this.titleOf(req.app);
    const node = w.tree.get(req.target);
    if (!node) return deny('no such node');
    if (node.disabled) return deny('disabled');
    // view や agent が何を言っても、アプリが公開した action 以外は起こせない
    if (!node.actions?.includes(req.action)) return deny(`${node.role} は ${req.action} を公開していない`);
    // agent のワークスペース: sensitive でないノードは、提案なしで直接動かせる (人のフォーカスは奪わないので focus は使わない)
    const direct = req.by === 'agent' && this.policy.agentDirect && !node.sensitive && !req.proposal;
    if (direct && req.action === 'focus') return deny('agent は focus を使わない');
    if (req.by === 'agent' && !direct) {
      const p = this.proposals.find((x) => x.id === req.proposal);
      if (!p || (p.status !== 'approved' && p.status !== 'running')) return deny('承認された提案がない');
      if (node.sensitive && !p.preconditions.some(c => c.app === req.app && c.target === req.target && c.state.sensitive))
        return deny('操作に新たな承認が必要');
      if (!p.steps.some((s) => !isLayoutStep(s) && s.app === req.app && s.target === req.target && s.action === req.action && s.data === req.data))
        return deny('提案に含まれない操作');
    }
    this.audit.push(entry);
    // 人のフォーカスは先に動かす: アプリ (Worker のコンポーネントなど) の返事を待つ間に打った文字も、その入力欄に届く。
    // アプリが返す木のフォーカスが正なので、アプリが別の場所へ回せば (ターミナルの画面 → コマンド行など) そちらが勝つ
    if (req.by === 'human' && req.action === 'focus') w.tree.focus = req.target;
    const before = req.by === 'agent' && req.action !== 'focus' ? activityStates(w.tree) : undefined;
    const record = (outcome: ActionOutcome | void) => {
      if (before) {
        const after = activityStates(w.tree);
        entry.changes = [];
        for (const id of new Set([...before.keys(), ...after.keys()])) {
          if (before.get(id) !== after.get(id)) entry.changes.push({ target: id, before: before.get(id), after: after.get(id) });
          if (entry.changes.length === 12) break;
        }
      }
      entry.result = outcome?.ok === false ? 'failed' : 'ok';
      if (outcome) entry.outcome = outcome;
      if (outcome?.ok === false) entry.reason = outcome.message;
    };
    const fail = (error: unknown) => record({ ok: false, code: 'action_failed', message: String(error) });
    try {
      const result = w.app.onAction(structuredClone({ t: 'action', ...req }));
      if (result && 'then' in result) {
        entry.result = 'running';
        this.completedAction.set(entry, Promise.resolve(result).then(record, fail).then(() => { this.onChange(); }));
      } else record(result);
    } catch (error) { fail(error); }
    return entry;
  }

  // ---- 人間の入力 (意味的な入力に変換する) ----
  pointerDown(x: number, y: number): void {
    this.selectingText = false;
    if (this.clearReadSelection()) this.onChange();
    // 通知は窓より上にあるので先に見る。× で閉じる。本文を押すと、出した窓へフォーカスして閉じる
    const note = this.noticeRects.find((n) => inside(n.rect, x, y));
    if (note) {
      if (!inside(note.close, x, y)) {
        if (note.group && this.onOpenNoticeGroup) {
          this.onOpenNoticeGroup(note.group);
          return;
        }
        if (this.wins.some((w) => w.app.id === note.window)) this.showWindow(note.window);
      }
      this.onDismissNotice(note.id);
      this.onChange();
      return;
    }
    const chip = this.chips.find((c) => inside(c.rect, x, y));
    if (chip) {
      this.restoreApp(chip.app, 'human');
      return;
    }
    this.hover = { x, y };
    const top = this.windowAt(x, y);
    const button = this.titleButtons.find(b => (!top || b.app === top.app) && inside(b.rect, x, y));
    if (button) {
      this.pressedTitleButton = button;
      return;
    }
    const edge = !this.zoomed && top && this.isFloating(top.app) ? resizeEdge(top.tile, x, y) : undefined;
    if (top && edge) {
      this.beginPlacement(top, x, y, edge);
      return;
    }
    const div = this.zoomed ? undefined : this.dividers.find((d) => inside(grow(d.rect, 3), x, y));
    if (div) {
      this.dividerDrag = div;
      return;
    }
    // タブ / タイトルバーを掴む: 少し動かすまではフォーカスの移動 (タブは切り替え) だけ
    const tab = this.tabRects.find(t => (!top || groupOf(this.tiles, t.app)?.app === top.app) && inside(t.rect, x, y));
    const title = tab ? null : [...this.titles].find(([id, r]) => (!top || id === top.app) && inside(r, x, y));
    const app = tab?.app ?? title?.[0];
    if (app) {
      if (this.freePlacement && !this.isFloating(app)) {
        if (tab) this.showWindow(app);
        else {
          this.focusApp(app);
          this.onChange();
        }
        return;
      }
      if (this.freePlacement && title && top) {
        this.beginPlacement(top, x, y);
        return;
      }
      // Tabs retain their click and drag behavior within a tiling group.
      this.focusApp(app);
      this.drag = { app, x, y, sx: x, sy: y, active: false, drop: null, valid: false, reason: '', label: '', fromTab: !!tab, next: null };
      this.onChange();
      return;
    }
    const read = this.readHit(top?.app, x, y);
    if (read) {
      this.focusApp(read.app);
      this.clearEditor();
      const position = positionInText(read.block, x, y, this.measure);
      this.readSelection = { app: read.app, anchor: position, cursor: position };
      this.selectingRead = true;
      this.onChange();
      return;
    }
    const h = [...this.hits].reverse().find(e => (!top || e.app === top.app) && inside(e.hit.rect, x, y));
    if (!h) {
      if (top) {
        this.focusApp(top.app);
        this.onChange();
      }
      return;
    }
    this.focusApp(h.app);
    this.cancelPreedit();
    this.dispatch({ app: h.app, target: h.hit.node, action: 'focus', by: 'human' });
    if (h.hit.textOrigin !== undefined) {
      this.selectingText = this.placeTextCursor(x, h.hit, false);
    } else if (h.hit.action) this.dispatch({ app: h.app, target: h.hit.node, action: h.hit.action, by: 'human' });
    else if (h.hit.widget !== 'textField') this.dispatch({ app: h.app, target: h.hit.node, action: 'click', by: 'human' });
  }

  /** タイトルバーのダブルクリックでズーム、境界のダブルクリックで均等にする */
  doubleClick(x: number, y: number): void {
    const div = this.dividers.find((d) => inside(grow(d.rect, 3), x, y));
    if (div) {
      const node = nodeAtPath(this.tiles, div.path);
      if (node) this.tiles = setRatio(this.tiles, div.path, (equalize(node) as Extract<TileNode, { kind: 'split' }>).ratio);
      this.onChange();
      return;
    }
    const top = this.windowAt(x, y);
    if (this.titleButtons.some(b => b.app === top?.app && inside(b.rect, x, y))) return;
    const title = [...this.titles].find(([id, r]) => (!top || id === top.app) && inside(r, x, y));
    if (title) this.applyLayout({ type: 'zoom', app: this.zoomed === title[0] ? null : title[0] }, 'human');
  }

  pointerMove(x: number, y: number): void {
    this.hover = { x, y };
    if (this.selectingRead && this.readSelection) {
      let nearest: SelectableText | undefined;
      let distance = Infinity;
      for (const hit of this.readHits) {
        if (hit.app !== this.readSelection.app) continue;
        const dy = Math.max(hit.visible.y - y, y - hit.visible.y - hit.visible.h, 0);
        if (dy >= distance) continue;
        nearest = hit.block;
        distance = dy;
      }
      if (nearest) this.readSelection.cursor = positionInText(nearest, x, y, this.measure);
      this.onChange();
      return;
    }
    if (this.selectingText && this.editor) {
      const h = this.hits.find(h => h.app === this.editor?.app && h.hit.node === this.editor.node);
      if (h) this.placeTextCursor(x, h.hit, true);
      return;
    }
    const moving = this.placementDrag;
    if (moving) {
      const dx = x - moving.x, dy = y - moving.y;
      moving.active ||= Math.hypot(dx, dy) > 4;
      if (moving.active) {
        const area = this.areaFor(this.minimized.length);
        const minimum = this.minimumWindowSize(moving.app);
        const neighbors = this.windowStack.filter(w => w.app !== moving.app && w.content);
        moving.rect = moving.edge
          ? resizeWindow(moving.from, area, moving.edge, dx, dy, minimum, neighbors.map(w => w.tile), GAP)
          : fitWindow({ ...moving.from, x: moving.from.x + dx, y: moving.from.y + dy }, area, minimum.h);
        moving.snap = moving.edge ? null : this.placementSnap(moving, area, x, y, minimum, neighbors);
      }
      this.onChange();
      return;
    }
    if (this.dividerDrag) {
      const d = this.dividerDrag;
      const r = d.dir === 'row' ? (x - d.area.x) / d.area.w : (y - d.area.y) / d.area.h;
      this.tiles = setRatio(this.tiles, d.path, Math.min(0.85, Math.max(0.15, r)));
      this.snapTiles = true;
      this.onChange();
      return;
    }
    const g = this.drag;
    if (g) {
      g.x = x;
      g.y = y;
      if (!g.active && Math.hypot(x - g.sx, y - g.sy) > 5) {
        g.active = true;
        if (this.zoomed) this.zoomed = null; // ズーム中に掴んだら、元に戻してから運ぶ
      }
      if (g.active) this.updateDrop();
    }
    this.onChange();
  }

  /** ホイール: ポインタの下の窓をスクロールする */
  wheel(x: number, y: number, dy: number): void {
    const top = this.windowAt(x, y);
    for (const [app, r] of this.tileRects) {
      if (top && app !== top.app) continue;
      if (!inside(r, x, y)) continue;
      const sp = this.scrollOf(app);
      sp.target = Math.max(0, Math.min(this.scrollMax.get(app) ?? 0, sp.target + dy));
      if (!this.animations) sp.snap();
      this.onChange();
      return;
    }
  }

  private scrollOf(app: AppId): Spring {
    let sp = this.scrolls.get(app);
    if (!sp) this.scrolls.set(app, (sp = new Spring(0, PREVIEW_SPRING)));
    return sp;
  }

  pointerUp(): void {
    this.selectingRead = false;
    const moving = this.placementDrag;
    if (moving) {
      this.placementDrag = null;
      if (moving.snap?.kind === 'maximize') {
        if (this.zoomed !== moving.app) {
          this.rememberWindowSize(moving);
          this.applyLayout({ type: 'zoom', app: moving.app }, 'human');
        }
        else this.onChange();
        return;
      }
      if (moving.active) {
        this.rememberWindowSize(moving);
        this.placements = this.currentPlacements().filter(p => p.app !== moving.app);
        this.placements.push({ app: moving.app, rect: moving.snap?.rect ?? moving.rect, attached: moving.snap?.kind === 'space' });
        this.zoomed = null;
        this.logLayout('human', moving.edge ? 'resize window' : 'move window', moving.app, 'ok');
      }
      this.onChange();
      return;
    }
    if (this.pressedTitleButton) {
      const button = this.pressedTitleButton;
      this.pressedTitleButton = null;
      const current = this.titleButtons.find(b => b.op.type === button.op.type && b.app === button.app);
      if (current && inside(current.rect, this.hover.x, this.hover.y) &&
          (!this.freePlacement || this.windowAt(this.hover.x, this.hover.y)?.app === current.app)) {
        if (current.op.type === 'toggle-floating') {
          this.focusApp(current.app);
          this.toggleFloating(current.app);
        } else this.applyLayout(current.op, 'human');
      }
      return;
    }
    this.selectingText = false;
    this.dividerDrag = null;
    const g = this.drag;
    this.drag = null;
    if (g && !g.active && g.fromTab) this.showWindow(g.app);
    if (g?.active && g.drop && g.valid) {
      const from = this.preview?.rect.value;
      if (g.drop.kind === 'minimize') this.minimizeApp(g.app, 'human');
      else if (g.next) {
        this.placements = [];
        this.tiles = g.next;
        // 運んだ窓は、プレビューの位置から本来の位置へ広がる
        if (from && g.drop.kind !== 'tab') this.anims.set(g.app, new AnimatedRect(from, TILE_SPRING));
        if (g.drop.kind === 'tab') this.anims.delete(g.app);
        this.focusApp(g.app);
        this.logLayout('human', `move ${g.app}: ${describeDrop(g.drop)}`, g.app, 'ok');
      }
    }
    if (this.preview) this.preview.alpha.target = 0;
    this.pill.target = 0;
    this.onChange();
  }

  pointerCancel(): void {
    this.cancelPointerGesture();
    this.onChange();
  }

  private cancelPointerGesture(): void {
    this.pressedTitleButton = null;
    this.selectingText = false;
    this.selectingRead = false;
    this.dividerDrag = null;
    this.drag = this.placementDrag = null;
    if (this.preview) this.preview.alpha.target = 0;
    this.pill.target = 0;
    this.snapTiles = true;
  }

  get placingWindow(): boolean {
    return this.placementDrag?.active ?? false;
  }

  isFloating(app: AppId): boolean {
    return this.freePlacement && this.floatingWindows.has(app);
  }

  toggleFloating(app: AppId): void {
    if (!this.freePlacement || !this.wins.some(w => w.app.id === app)) return;
    if (!this.floatingWindows.delete(app)) this.floatingWindows.add(app);
    if (this.placementDrag?.app === app || this.drag?.app === app) this.cancelPointerGesture();
    this.onChange();
  }

  private windowAt(x: number, y: number): WindowInfo | undefined {
    if (!this.freePlacement) return undefined;
    return this.windowStack.findLast(w => w.content && inside(w.tile, x, y));
  }

  private beginPlacement(w: WindowInfo, x: number, y: number, edge?: ResizeEdge) {
    const area = this.areaFor(this.minimized.length);
    const fromMaximized = this.zoomed === w.app;
    const minimum = this.minimumWindowSize(w.app);
    const placement = this.placements.find(p => p.app === w.app);
    const attached = !edge && this.isAttached(w.app, placement, area, minimum);
    let from = fitWindow(w.tile, area, placement?.attached === false ? minimum.h : undefined);
    if (attached || fromMaximized) {
      const size = attached ? this.normalWindowSizes.get(w.app) ?? defaultWindowSize(placement?.rect ?? w.tile, area, minimum) : placement?.rect ?? w.tile;
      from = fitWindow({ ...w.tile, ...size }, area);
      const offset = x - w.tile.x;
      // Keep the handle at the left edge under the pointer, or preserve its relative position elsewhere.
      from.x = x - (offset <= TITLE_H ? offset : offset * from.w / w.tile.w);
      from.y = w.tile.y;
    }
    this.focusApp(w.app);
    this.placementDrag = { app: w.app, from, rect: from, x, y, edge, fromMaximized,
      ...(attached && { attachedRect: w.tile }), snap: null, active: false };
    this.onChange();
  }

  private minimumWindowSize(app: AppId): WindowSize {
    return { w: Math.max(120, this.minWidths.get(app) ?? 0), h: TITLE_H + MIN_CONTENT_H + RESIZE_BORDER };
  }

  private placementSnap(drag: PlacementDrag, area: Rect, x: number, y: number, minimum: WindowSize, neighbors: WindowInfo[]): PlacementDrag['snap'] {
    const atTop = y <= TOP_SNAP_EDGE;
    if (atTop && nearCenter(x, area.x, area.w, 0.2)) return { kind: 'maximize' };
    // Let the top-edge strip hit the pane immediately underneath it.
    const paneY = atTop ? Math.max(y, area.y) : y;
    if (!inside(area, x, paneY) || (drag.attachedRect && inside(drag.attachedRect, x, paneY))) return null;
    const pane = neighbors.findLast(w => inside(w.tile, x, paneY));
    if (pane) {
      const r = pane.tile;
      if (r.w >= minimum.w && r.h >= minimum.h && nearCenter(x, r.x, r.w, 0.5) &&
          (atTop || nearCenter(paneY, r.y, r.h, 0.5)) &&
          this.isAttached(pane.app, this.placements.find(p => p.app === pane.app), area, this.minimumWindowSize(pane.app))) {
        return { kind: 'space', rect: r };
      }
      return null;
    }
    const placed = this.placements.find(p => p.app === drag.app);
    if (drag.fromMaximized || !placed) return null;
    const slot = vacantWindowSlot(area, neighbors.map(w => grow(w.tile, GAP)), { x, y: paneY }, minimum);
    const from = fitWindow(placed.rect, area);
    return slot && (slot.x !== from.x || slot.y !== from.y || slot.w !== from.w || slot.h !== from.h) ? { kind: 'space', rect: slot } : null;
  }

  private rememberWindowSize(drag: PlacementDrag): void {
    const { w, h } = drag.rect;
    this.normalWindowSizes.set(drag.app, { w, h });
  }

  private isAttached(app: AppId, placement: WindowPlacement | undefined, area: Rect, minimum: WindowSize): boolean {
    if (!placement) return true;
    if (placement.attached !== undefined) return placement.attached;
    // Sessions saved before placements recorded their kind can still contain tiles or filled vacancies.
    const rect = fitWindow(placement.rect, area);
    const same = (other: Rect | null | undefined) => other && Math.abs(rect.x - other.x) < 1 && Math.abs(rect.y - other.y) < 1 &&
      Math.abs(rect.w - other.w) < 1 && Math.abs(rect.h - other.h) < 1;
    if (same(computeRects(this.tiles, area, GAP).tiles.get(app))) return true;
    const tiled = new Set(leaves(this.tiles));
    const occupied = this.currentPlacements().filter(p => p.app !== app && tiled.has(p.app)).map(p => grow(fitWindow(p.rect, area), GAP));
    return Boolean(same(vacantWindowSlot(area, occupied, { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, minimum)));
  }

  private currentPlacements(): WindowPlacement[] {
    const existing = new Set(this.placements.map(p => p.app));
    return [...this.placements, ...this.windowStack.filter(w => !existing.has(w.app)).map(w => ({ app: w.app, rect: w.tile, attached: true }))];
  }

  /** ドラッグ中の窓 (テストと UI 用) */
  windowDrag(): WindowDrag | null {
    if (!this.drag) return null;
    const { sx: _sx, sy: _sy, fromTab: _t, next: _n, ...rest } = this.drag;
    return rest;
  }

  private dockRect(count: number): Rect | null {
    return count > 0 ? { x: GAP, y: this.size.h - GAP - DOCK_H, w: this.size.w - 2 * GAP, h: DOCK_H } : null;
  }

  /** 描かずに画面の大きさだけを知らせる (見えていないワークスペースの shell。配置の検査に使う) */
  setSize(width: number, height: number): void {
    this.size = { w: width, h: height };
    this.area = this.areaFor(this.minimized.length);
  }

  private areaFor(minimizedCount: number): Rect {
    const dock = count(minimizedCount);
    return { x: GAP, y: GAP, w: this.size.w - 2 * GAP, h: this.size.h - 2 * GAP - dock };
    function count(n: number) {
      return n > 0 ? DOCK_H + GAP : 0;
    }
  }

  /** ドラッグ中に出る「最小化」の受け口 (ドックがあればドックそのもの) */
  private dropDock(): Rect {
    return (
      this.dockRect(this.minimized.length) ?? { x: this.size.w / 2 - 90, y: this.area.y + this.area.h - 36 - 40, w: 180, h: 36 }
    );
  }

  private updateDrop() {
    const g = this.drag!;
    const hit = hitDrop(this.tiles, this.area, GAP, g.app, g.x, g.y, { titleH: TITLE_H, dock: this.dropDock() });
    this.pill.target = 1;
    g.drop = hit?.drop ?? null;
    g.next = null;
    g.valid = false;
    g.reason = '';
    g.label = '';
    if (!hit) return;
    g.label = describeDrop(hit.drop);
    let preview = hit.preview;
    if (hit.drop.kind === 'minimize') {
      g.reason = removeApp(this.tiles, g.app) ? this.invalidReason(removeApp(this.tiles, g.app)!, this.minimized.length + 1) : '最後の窓は最小化できない';
    } else {
      const next = applyDrop(this.tiles, g.app, hit.drop);
      if (!next) {
        g.drop = null;
        return;
      }
      g.next = next;
      g.reason = this.invalidReason(next, this.minimized.length);
      // 差し込みとライブプレビューでは、落とした後の実際の位置をプレビューにする
      if (hit.drop.kind === 'insert' || (this.previewMode === 'live' && hit.drop.kind !== 'tab')) preview = computeRects(next, this.area, GAP).tiles.get(g.app) ?? preview;
    }
    g.valid = g.reason === '';
    const p = (this.preview ??= { rect: new AnimatedRect(preview, PREVIEW_SPRING), alpha: new Spring(0, PREVIEW_SPRING), valid: true, label: '' });
    if (p.alpha.x < 0.02) p.rect = new AnimatedRect({ x: g.x - 20, y: g.y - 20, w: 40, h: 40 }, PREVIEW_SPRING); // 現れるときはポインタの位置から広がる
    p.rect.target = preview;
    p.alpha.target = 1;
    p.valid = g.valid;
    // 最小化は受け口そのものが状態を示すので、プレビューにラベルを重ねない
    p.label = hit.drop.kind === 'minimize' ? '' : g.valid ? g.label : g.reason;
  }

  /** 分割後に、どの窓も検証済みの最小幅 (veriss で証明する範囲と同じ下限) と最低限の高さを保てるか */
  private invalidReason(next: TileNode, minimizedCount: number): string {
    // まだ画面の大きさを知らない (一度も描いていない) shell では、幅を確かめられない。最初に描くときに配置する
    if (this.size.w <= 0 || this.size.h <= 0) return '';
    const { tiles } = computeRects(next, this.areaFor(minimizedCount), GAP);
    for (const [app, r] of tiles) {
      const min = this.minWidths.get(app) ?? 0;
      if (r.w < min) return `${this.titleOf(app)} が最小幅 ${min}px を下回る`;
      if (r.h - TITLE_H < MIN_CONTENT_H) return `${this.titleOf(app)} の高さが足りない`;
    }
    return '';
  }

  private titleOf(app: AppId): string {
    const w = this.wins.find((x) => x.app.id === app);
    if (!w) return this.pendingTitles.get(app) ?? app;
    const t = w.tree;
    return (t.root && t.get(t.root)?.label) || app;
  }

  // ---- 窓の追加と削除 (プラットフォームのアプリの起動と終了) ----
  refreshLocale() {
    for (const { app } of this.wins) app.onLocaleChange?.();
  }

  /** 開いている窓 (表示中・タブの中・ドックの中のすべて) */
  windows(): { id: AppId; title: string }[] {
    return this.wins.map((w) => ({ id: w.app.id, title: this.titleOf(w.app.id) }));
  }

  get focusedWindow(): AppId {
    return this.wins[this.focusedWin].app.id;
  }

  /** Bring a docked, tabbed or zoom-obscured window back into view. */
  showWindow(id: AppId): string {
    if (!this.wins.some(w => w.app.id === id)) return `${id} は開いていない`;
    if (this.minimized.includes(id)) {
      const error = this.restoreApp(id);
      if (error) return error;
    }
    this.tiles = activateTab(this.tiles, id);
    if (this.zoomed !== id) this.zoomed = null;
    this.focusApp(id);
    this.onChange();
    this.onWindowShown(id);
    return '';
  }

  private addWindow(app: App, from?: Rect) {
    if (this.wins.some((w) => w.app.id === app.id)) throw new Error(`窓 ${app.id} はすでにある`);
    const w: Win = { app, tree: new SemanticTree() };
    this.wins.push(w);
    app.start((u) => this.receive(w, u));
    if (from) this.anims.set(app.id, new AnimatedRect(from, TILE_SPRING));
  }

  private removeWindow(id: AppId) {
    this.normalWindowSizes.delete(id);
    this.floatingWindows.delete(id);
    if (this.readSelection?.app === id) this.clearReadSelection();
    const focused = this.wins[this.focusedWin]?.app.id;
    const i = this.wins.findIndex((w) => w.app.id === id);
    if (i < 0) return;
    const [w] = this.wins.splice(i, 1);
    w.app.stop?.();
    this.onWindowClosed(id);
    const cur = this.anims.get(id)?.value;
    // 閉じた窓は、その場で縮みながら消える
    if (cur) this.leaving.set(id, { rect: new AnimatedRect(cur, TILE_SPRING), alpha: new Spring(1, TILE_SPRING) });
    for (const m of [this.anims, this.minWidths, this.scrolls, this.scrollMax, this.tileRects, this.titles]) m.delete(id);
    this.focusedWin = Math.max(0, this.wins.findIndex((x) => x.app.id === (focused === id ? leaves(this.tiles)[0] : focused)));
  }

  private focusApp(app: AppId) {
    if (this.readSelection?.app !== app) this.clearReadSelection();
    if (this.editor?.app !== app) this.clearEditor();
    this.focusedWin = this.wins.findIndex((w) => w.app.id === app);
    const placement = this.placements.find(p => p.app === app);
    if (placement && placement !== this.placements.at(-1)) this.placements = [...this.placements.filter(p => p.app !== app), placement];
  }

  // ---- レイアウトの操作 (人のキー操作・ドラッグと、agent の提案の両方がここを通る) ----
  private logLayout(by: Actor, what: string, app: AppId, result: 'ok' | 'denied', reason?: string, proposal?: string, before?: LayoutState, title?: string) {
    const entry: AuditEntry = { at: Date.now(), by, app, target: what, action: 'layout', result, reason, proposal };
    if (by === 'agent') {
      if (app !== '*') entry.windowTitle = title ?? this.titleOf(app);
      if (before) entry.layoutChange = { before, after: this.state() };
    }
    this.audit.push(entry);
  }

  /** 状態に操作を当てた結果 (検証込み)。失敗なら理由の文字列 */
  private simulate(st: LayoutState, op: LayoutOp): LayoutState | string {
    const visible = (a: AppId) => allApps(st.tiles).includes(a);
    switch (op.type) {
      case 'move': {
        if (!visible(op.app)) return `${op.app} は配置されていない`;
        const next = applyDrop(st.tiles, op.app, op.drop);
        if (!next) return `${op.app} をそこへは動かせない`;
        const why = this.invalidReason(next, st.minimized.length);
        return why || { ...st, tiles: next, placements: undefined };
      }
      case 'zoom':
        if (op.app && !leaves(st.tiles).includes(op.app)) return `${op.app} は表示されていない`;
        return { ...st, zoomed: op.app };
      case 'minimize': {
        if (!visible(op.app)) return `${op.app} は配置されていない`;
        const next = removeApp(st.tiles, op.app);
        if (!next) return '最後の窓は最小化できない';
        const why = st.placements ? '' : this.invalidReason(next, st.minimized.length + 1);
        return why || { ...st, tiles: next, minimized: [...st.minimized, op.app], zoomed: st.zoomed === op.app ? null : st.zoomed };
      }
      case 'restore': {
        if (!st.minimized.includes(op.app)) return `${op.app} はドックにない`;
        const rest = st.minimized.filter((a) => a !== op.app);
        return { ...st, tiles: this.placeWindow(st.tiles, op.app, rest.length), minimized: rest, zoomed: null };
      }
      case 'equalize':
        return { ...st, tiles: equalize(st.tiles), placements: undefined, zoomed: null };
      case 'launch': {
        if (!this.factory) return 'アプリを起動できない (窓の工場が無い)';
        if (!this.factory.has(op.app)) return `アプリ ${op.app} を開けない (インストールされていないか、1 つの窓だけのアプリですでに開いている)`;
        const id = this.factory.nextId(op.app);
        this.pendingTitles.set(id, this.factory.title(op.app));
        return { ...st, tiles: this.placeWindow(st.tiles, id, st.minimized.length), zoomed: null };
      }
      case 'close': {
        if (!visible(op.app) && !st.minimized.includes(op.app)) return `${op.app} は開いていない`;
        const next = removeApp(st.tiles, op.app) ?? (st.minimized.includes(op.app) ? st.tiles : null);
        if (!next || (allApps(next).length === 0 && !st.minimized.some((a) => a !== op.app))) return '最後の窓は閉じられない';
        return { ...st, placements: st.placements?.filter(p => p.app !== op.app), tiles: next, minimized: st.minimized.filter((a) => a !== op.app), zoomed: st.zoomed === op.app ? null : st.zoomed };
      }
    }
  }

  /** When a split would be too narrow, open a tab in the largest pane. */
  private placeWindow(tiles: TileNode, id: AppId, dockCount: number): TileNode {
    const area = this.areaFor(dockCount);
    const next = addToLargest(tiles, id, area, GAP);
    if (!this.invalidReason(next, dockCount)) return next;
    const rects = computeRects(tiles, area, GAP).tiles;
    const largest = [...rects].sort((a, b) => b[1].w * b[1].h - a[1].w * a[1].h)[0][0];
    return mapGroup(tiles, largest, l => ({ kind: 'leaf', app: id, tabs: [...(l.tabs ?? [l.app]), id] }));
  }

  private state(): LayoutState {
    return { tiles: this.tiles, minimized: [...this.minimized], zoomed: this.zoomed, ...(this.placements.length ? { placements: this.placements } : {}) };
  }

  canUndoArrangement(): boolean {
    const undo = this.lastArrangement;
    return Boolean(undo && undo.after === JSON.stringify(this.state()));
  }

  undoArrangement(): void {
    const undo = this.lastArrangement;
    if (!undo || !this.canUndoArrangement()) return;
    this.cancelPointerGesture();
    this.lastArrangement = undefined;
    this.tiles = undo.before.tiles;
    this.minimized = undo.before.minimized;
    this.zoomed = undo.before.zoomed;
    if (undo.focus) this.focusApp(undo.focus);
    this.placements = undo.before.placements ?? [];
    this.logLayout('human', 'undo equalize', '*', 'ok');
    this.onChange();
    if (undo.focus) this.onWindowShown(undo.focus);
  }

  /** 操作を当てる。成功なら ''、失敗なら理由 */
  applyLayout(op: LayoutOp, by: Actor, proposal?: string): string {
    const before = this.state();
    const r = this.simulate(before, op);
    const app = 'app' in op && op.app ? op.app : '*';
    const what = describeOp(op);
    if (typeof r === 'string') {
      this.logLayout(by, what, app, 'denied', r, proposal);
      this.onChange();
      return r;
    }
    if (op.type === 'close' && this.wins.find(w => w.app.id === op.app)?.app.requestClose?.()) return '';
    if (this.placementDrag) this.cancelPointerGesture();
    if (op.type === 'equalize') {
      const after = JSON.stringify(r);
      if (after !== JSON.stringify(before)) {
        this.lastArrangement = { before, after, focus: this.wins[this.focusedWin]?.app.id };
      }
    } else {
      this.lastArrangement = undefined;
    }
    this.placements = r.placements ?? [];
    // 最小化: 窓はドックの札に縮みながら消える
    if (op.type === 'minimize') {
      const cur = this.anims.get(op.app)?.value;
      if (cur) this.leaving.set(op.app, { rect: new AnimatedRect(cur, TILE_SPRING), alpha: new Spring(1, TILE_SPRING) });
      this.anims.delete(op.app);
    }
    // 起動: 窓を作り、画面の中央から広がる
    if (op.type === 'launch') {
      const id = this.factory!.nextId(op.app);
      const fin = computeRects(r.tiles, this.areaFor(r.minimized.length), GAP).tiles.get(id);
      if (fin && this.placements.length) this.placements = [...this.placements, { app: id, rect: fin, attached: true }];
      const from = fin ? { x: fin.x + fin.w / 2 - 20, y: fin.y + fin.h / 2 - 20, w: 40, h: 40 } : undefined;
      this.addWindow(this.factory!.create(op.app, id), from);
      this.pendingTitles.delete(id);
      this.tiles = r.tiles;
      this.minimized = r.minimized;
      this.zoomed = r.zoomed;
      this.focusApp(id);
      this.logLayout(by, `launch ${op.app} → ${id}`, id, 'ok', undefined, proposal, before);
      this.onChange();
      return '';
    }
    if (op.type === 'close') {
      this.tiles = r.tiles;
      this.minimized = r.minimized;
      this.zoomed = r.zoomed;
      const title = this.titleOf(op.app);
      this.removeWindow(op.app);
      this.logLayout(by, what, op.app, 'ok', undefined, proposal, before, title);
      this.onChange();
      return '';
    }
    // 元に戻す: ドックの札の位置から広がる
    if (op.type === 'restore') {
      const chip = this.chips.find((c) => c.app === op.app)?.rect;
      if (chip) this.anims.set(op.app, new AnimatedRect(chip, TILE_SPRING));
    }
    this.tiles = r.tiles;
    this.minimized = r.minimized;
    this.zoomed = r.zoomed;
    if (op.type === 'restore' || op.type === 'zoom' && op.app) this.focusApp((op as { app: AppId }).app);
    const focused = this.wins[this.focusedWin]?.app.id;
    if (focused && !leaves(this.tiles).includes(focused)) this.focusApp(leaves(this.tiles)[0]);
    this.logLayout(by, what, app, 'ok', undefined, proposal, before);
    this.onChange();
    return '';
  }

  /** Place two windows side by side with enough space for both clients. */
  arrangePair(left: AppId, right: AppId): string {
    if (left === right || !this.wins.some(w => w.app.id === left) || !this.wins.some(w => w.app.id === right)) return '並べる窓を開いてください。';
    this.cancelPointerGesture();
    const ratio = 0.4;
    const minRowWidth = Math.max(560, Math.ceil(Math.max(
      (this.minWidths.get(left) ?? 0) / ratio,
      (this.minWidths.get(right) ?? 0) / (1 - ratio),
    )) + GAP);
    this.minimized = [...new Set([...this.minimized, ...allApps(this.tiles)])].filter(id => id !== left && id !== right);
    this.tiles = { kind: 'split', dir: 'row', ratio, minRowWidth, a: leaf(left), b: leaf(right) };
    this.placements = [];
    this.zoomed = null;
    this.focusApp(right);
    this.logLayout('human', 'arrange windows', right, 'ok');
    this.onChange();
    return '';
  }

  minimizeApp(app: AppId, by: Actor = 'human'): string {
    return this.applyLayout({ type: 'minimize', app }, by);
  }

  restoreApp(app: AppId, by: Actor = 'human'): string {
    return this.applyLayout({ type: 'restore', app }, by);
  }

  /** The live text target can change between frames, including while an IME request is pending. */
  textTarget(): { app: AppId; node: NodeId; generation: number } | null {
    if (this.readSelection) return null;
    const w = this.wins[this.focusedWin];
    const node = w?.tree.focus;
    return node && w.tree.get(node)?.role === 'textbox' ? { app: w.app.id, node, generation: this.editGeneration } : null;
  }

  private cancelPreedit() {
    if (this.preedit) this.editGeneration++;
    this.preedit = '';
  }

  private readHit(app: AppId | undefined, x: number, y: number) {
    return this.readHits.findLast(hit => (!app || hit.app === app) && inside(hit.visible, x, y));
  }

  private clearReadSelection(): boolean {
    const active = this.readSelection !== null;
    this.readSelection = null;
    this.selectingRead = false;
    return active;
  }

  /** Only the range selected by a human in the focused window is copied. */
  copySelection(): string {
    const selection = this.readSelection;
    if (selection) {
      const visible = this.zoomed ? this.zoomed === selection.app : leaves(this.tiles).includes(selection.app);
      if (this.focusedWindow !== selection.app || !visible) return '';
      const tree = this.tree(selection.app);
      return [...selectedRanges(tree, selection)].map(([id, { start, end }]) => tree.get(id)?.label?.slice(start, end) ?? '').join('\n\n');
    }
    const editor = this.activeEditor();
    if (!editor || editor.anchor === editor.cursor || this.preedit) return '';
    return [...editor.value].slice(Math.min(editor.anchor, editor.cursor), Math.max(editor.anchor, editor.cursor)).join('');
  }

  private clearEditor() {
    this.editGeneration++;
    this.editor = null;
    this.preedit = '';
    this.selectingText = false;
  }

  private activeEditor() {
    const target = this.textTarget();
    if (!target) return null;
    if (!this.editor || this.editor.app !== target.app || this.editor.node !== target.node) {
      const field = this.tree(target.app).get(target.node)!;
      this.editor = { ...target, text: new TextEditor(field.value ?? '') };
    }
    return this.editor.text;
  }

  private placeTextCursor(x: number, hit: HitRegion, extend: boolean) {
    const editor = this.activeEditor();
    const field = this.wins[this.focusedWin]?.tree.get(hit.node);
    if (!editor || !field?.actions?.includes('setValue') || hit.textOrigin === undefined) return false;
    const offset = editor.offsetAt(x - hit.textOrigin, s => s ? this.measure(s, M.fontSize, 400) : 0);
    editor.setRange(extend ? editor.anchor : offset, offset);
    this.onChange();
    return true;
  }

  /** Set the focused range on behalf of a native accessibility client. */
  setTextSelection(app: AppId, node: NodeId, anchor: number, cursor: number) {
    const w = this.wins.find(w => w.app.id === app);
    const field = w?.tree.get(node);
    if (field?.role !== 'textbox' || field.disabled || !field.actions?.includes('setValue')) return;
    this.activate(app, node);
    this.activeEditor()?.setRange(anchor, cursor);
    this.onChange();
  }

  input(msg: ImeFromHost): void {
    const w = this.wins[this.focusedWin];
    if (!w) return;
    if (this.readSelection) {
      if (msg.t !== 'key' || msg.key === 'Enter' || msg.key === 'Space') return;
      this.clearReadSelection();
      this.onChange();
      if (msg.key === 'Escape') return;
    }
    const focus = w.tree.focus ? w.tree.get(w.tree.focus) : undefined;
    const app = w.app.id;
    const editor = this.activeEditor();
    if (msg.t === 'text-motion') {
      if (editor && focus?.actions?.includes('setValue') && !this.preedit) {
        editor.move(msg.motion, msg.extend);
        this.onChange();
      }
      return;
    }
    if (msg.t === 'ime-preedit') {
      if (focus?.role === 'textbox') {
        this.preedit = msg.text;
        this.preeditCursor = msg.cursor !== undefined && msg.cursor >= 0 ? msg.cursor : undefined;
      }
      this.onChange();
      return;
    }
    if (msg.t === 'ime-commit') {
      this.preedit = '';
      // 確定した文字列だけを action にする
      const edit = editor && focus && !focus.disabled && msg.text ? editor.replace(msg.text, focus.actions ?? []) : null;
      if (edit && focus) this.dispatch({ app, target: focus.id, ...edit, by: 'human' });
      else this.onChange();
      return;
    }
    const dirs: Record<string, Edge> = { MoveLeft: 'left', MoveRight: 'right', MoveUp: 'top', MoveDown: 'bottom' };
    switch (msg.key) {
      case 'Tab':
      case 'ShiftTab':
        this.moveFocus(msg.key === 'Tab' ? 1 : -1);
        break;
      case 'Space':
      case 'Enter':
        if (focus && focus.role !== 'textbox') this.dispatch({ app, target: focus.id, action: 'click', by: 'human' });
        // 入力欄が click (送信) を公開していれば、Enter で送信する (ターミナルのコマンド行など)
        else if (msg.key === 'Enter' && focus?.role === 'textbox' && focus.actions?.includes('click') && !this.preedit)
          this.dispatch({ app, target: focus.id, action: 'click', by: 'human' });
        break;
      case 'Workspace1':
      case 'Workspace2':
        this.onWorkspaceKey(msg.key === 'Workspace1' ? 1 : 2);
        break;
      case 'Launcher': {
        // ランチャー (システムのアプリ) を開く。開いていればそこへフォーカスする
        const open = this.wins.find((x) => x.app.id === 'launcher');
        if (open) this.showWindow('launcher');
        else this.applyLayout({ type: 'launch', app: 'launcher' }, 'human');
        this.onChange();
        break;
      }
      case 'Backspace':
      case 'Delete': {
        const edit = editor && focus && !focus.disabled && !this.preedit ? editor.replace('', focus.actions ?? [], msg.key === 'Delete' ? 'forward' : 'backward') : null;
        if (edit && focus) this.dispatch({ app, target: focus.id, ...edit, by: 'human' });
        break;
      }
      case 'Escape':
        this.pressedTitleButton = null;
        this.cancelPreedit();
        if (this.drag || this.placementDrag || this.dividerDrag) {
          this.pointerCancel();
        } else if (this.noticeRects.length) this.onDismissNotice(this.noticeRects[0].id); // 出ている通知の新しいものから閉じる
        else if (this.zoomed) this.zoomed = null;
        this.onChange();
        break;
      case 'NextWindow':
      case 'PreviousWindow': {
        const delta = msg.key === 'NextWindow' ? 1 : -1;
        this.showWindow(this.wins[(this.focusedWin + delta + this.wins.length) % this.wins.length].app.id);
        break;
      }
      case 'MoveLeft':
      case 'MoveRight':
      case 'MoveUp':
      case 'MoveDown': {
        // AeroSpace の move のように、向きの隣の窓と入れ替える
        if (this.zoomed) break;
        const other = neighbor(this.tiles, this.area, GAP, app, dirs[msg.key]);
        if (other) this.applyLayout({ type: 'move', app, drop: { kind: 'swap', target: other } }, 'human');
        break;
      }
      case 'Zoom':
        this.applyLayout({ type: 'zoom', app: this.zoomed === app ? null : app }, 'human');
        break;
      case 'Minimize':
        this.minimizeApp(app, 'human');
        break;
      case 'Equalize':
        this.applyLayout({ type: 'equalize' }, 'human');
        break;
    }
  }

  /** フォーカス順は木の順。表示中の窓をまたいで巡回する */
  private moveFocus(dir: 1 | -1) {
    const shown = this.zoomed ? [this.zoomed] : leaves(this.tiles);
    const order: { app: AppId; node: SemanticNode }[] = this.wins
      .filter((w) => shown.includes(w.app.id))
      .flatMap((w) => w.tree.actionable().filter((n) => n.actions?.includes('focus')).map((node) => ({ app: w.app.id, node })));
    if (order.length === 0) return;
    const w = this.wins[this.focusedWin];
    const cur = order.findIndex((o) => o.app === w.app.id && o.node.id === w.tree.focus);
    // フォーカスが無いときは、Tab で先頭、Shift+Tab で末尾へ
    const next = cur === -1 ? order[dir === 1 ? 0 : order.length - 1] : order[(cur + dir + order.length) % order.length];
    this.focusApp(next.app);
    this.cancelPreedit();
    this.revealFocus = true;
    this.dispatch({ app: next.app, target: next.node.id, action: 'focus', by: 'human' });
  }

  // ---- agent API (MCP の tool にそのまま写す) ----
  /** sensitive なノードの value は伏せる */
  getTree(app?: AppId): { app: AppId; root: NodeId | null; nodes: SemanticNode[] }[] {
    return this.wins
      .filter((w) => !app || w.app.id === app)
      .map((w) => ({
        app: w.app.id,
        root: w.tree.root,
        // ターミナルの描画用の格子は渡さない (文字は value にある)
        nodes: w.tree.walk().map(({ screen: _screen, ...n }) => (n.sensitive && n.value !== undefined ? { ...n, value: '[redacted]' } : structuredClone(n))),
      }));
  }

  /** スクリーンリーダー向けのミラー DOM の材料: 表示中の窓のツリー、widget の位置、ドック、フォーカス */
  accessibility(): {
    windows: { app: AppId; title: string; root: NodeId | null; nodes: SemanticNode[]; focused: boolean; rect: Rect | null }[];
    rects: Map<string, Rect>;
    minimized: { app: AppId; title: string; rect: Rect | null }[];
  } {
    const shown = this.zoomed ? [this.zoomed] : leaves(this.tiles);
    const focusedApp = this.wins[this.focusedWin]?.app.id;
    return {
      windows: shown.map((app) => {
        const t = this.tree(app);
        return { app, title: this.titleOf(app), root: t.root, nodes: t.walk().map((n) => structuredClone(n)), focused: app === focusedApp, rect: this.tileRects.get(app) ?? null };
      }),
      rects: new Map(this.hits.map((h) => [`${h.app}/${h.hit.node}`, h.hit.rect])),
      minimized: this.minimized.map((app) => ({ app, title: this.titleOf(app), rect: this.chips.find((c) => c.app === app)?.rect ?? null })),
    };
  }

  /** スクリーンリーダーの操作 (ミラー DOM の click) を、人の意味的な操作にする */
  activate(app: AppId, node: NodeId): void {
    const n = this.tree(app).get(node);
    if (!n) return;
    this.clearReadSelection();
    this.focusApp(app);
    this.cancelPreedit();
    this.onChange();
    if (n.actions?.includes('focus')) this.dispatch({ app, target: node, action: 'focus', by: 'human' });
    if (n.role !== 'textbox' && n.actions?.includes('click')) this.dispatch({ app, target: node, action: 'click', by: 'human' });
  }

  /** agent から見えるレイアウト (木・ドック・ズーム) */
  getLayout(): LayoutState {
    return structuredClone(this.state());
  }

  getNotifications(): NotificationCenterSnapshot {
    const notices = this.notices();
    return { total: notices.length, groups: groupNotifications(notices) };
  }

  propose(intent: string, steps: Step[]): { ok: true; proposal: Proposal } | { ok: false; errors: string[] } {
    const errors: string[] = [];
    let sensitive = false;
    let st = this.state();
    // 外 (MCP・パネルの JSON) から来るので、形を確かめてから使う
    if (typeof intent !== 'string') errors.push('intent は文字列');
    if (!Array.isArray(steps)) return { ok: false, errors: [...errors, 'steps は配列'] };
    const shapeErrors = steps.map((s, i) => stepShapeError(s, i)).filter((e): e is string => !!e);
    if (shapeErrors.length) return { ok: false, errors: [...errors, ...shapeErrors] };
    steps.forEach((s, i) => {
      if (isLayoutStep(s)) {
        // 窓を閉じると作業中の状態を失いうるので、自動承認しない
        if (s.op.type === 'close') sensitive = true;
        const r = this.simulate(st, s.op);
        if (typeof r === 'string') return errors.push(`steps[${i}]: ${r}`);
        st = r;
        return;
      }
      const w = this.wins.find((x) => x.app.id === s.app);
      const n = w?.tree.get(s.target);
      if (!n) return errors.push(`steps[${i}]: ${s.app}/${s.target} がない`);
      if (s.action === 'focus') return errors.push(`steps[${i}]: agent は focus を使わない (人間のフォーカスを奪わない)`);
      if (!n.actions?.includes(s.action)) return errors.push(`steps[${i}]: ${n.role} "${n.label}" は ${s.action} を公開していない`);
      if (n.sensitive) sensitive = true;
    });
    if (steps.length === 0) errors.push('steps が空');
    if (errors.length) return { ok: false, errors };
    const preconditions = steps.filter((s): s is ActionStep => !isLayoutStep(s)).map((s) => ({ app: s.app, target: s.target, state: nodeState(this.tree(s.app).get(s.target)!) }));
    const layoutBefore = steps.some(isLayoutStep) ? JSON.stringify(this.state()) : undefined;
    const p: Proposal = { id: `p${this.seq++}`, intent, steps: structuredClone(steps), status: 'pending', sensitive, preconditions, layoutBefore };
    this.proposals.push(p);
    if (this.policy.autoApproveSafe && !sensitive) this.approve(p.id);
    else this.onChange();
    return { ok: true, proposal: p };
  }

  approve(id: string): void {
    const p = this.proposals.find((x) => x.id === id);
    if (!p || p.status !== 'pending') return;
    // 提案と承認の間に人 (や別のアプリの更新) が状況を変えていたら、提案の意図と結果がずれる。実行せずに古い提案にする
    const stale = this.staleReason(p);
    if (stale) {
      p.status = 'stale';
      this.audit.push({ at: Date.now(), by: 'agent', app: '*', target: p.id, action: 'layout', result: 'denied', reason: `提案のあとに変わった: ${stale}`, proposal: p.id });
      this.onChange();
      return;
    }
    p.status = 'approved';
    this.runProposal(p, 0);
  }

  private runProposal(p: Proposal, from: number) {
    for (let i = from; i < p.steps.length; i++) {
      const s = p.steps[i];
      if (isLayoutStep(s)) {
        if (this.applyLayout(s.op, 'agent', p.id)) {
          this.finishProposal(p, 'failed');
          return;
        }
        continue;
      }
      const entry = this.dispatch({ app: s.app, target: s.target, action: s.action, data: s.data, by: 'agent', proposal: p.id });
      const pending = this.completedAction.get(entry);
      if (pending) {
        p.status = 'running';
        this.onChange();
        void pending.then(() => {
          if (entry.result === 'ok') this.runProposal(p, i + 1);
          else this.finishProposal(p, 'failed');
        });
        return;
      }
      if (entry.result !== 'ok') {
        this.finishProposal(p, 'failed');
        return;
      }
    }
    this.finishProposal(p, 'done');
  }

  private finishProposal(p: Proposal, status: 'done' | 'failed') {
    p.status = status;
    this.onChange();
  }

  private staleReason(p: Proposal): string {
    for (const c of p.preconditions) {
      const n = this.wins.find((w) => w.app.id === c.app)?.tree.get(c.target);
      if (!n) return `${c.app}/${c.target} がなくなった`;
      const now = nodeState(n);
      for (const k of Object.keys(c.state) as (keyof NodeState)[])
        if (JSON.stringify(now[k]) !== JSON.stringify(c.state[k])) return `${c.app}/${c.target} の ${k} が ${JSON.stringify(c.state[k])} → ${JSON.stringify(now[k])}`;
    }
    if (p.layoutBefore !== undefined && p.layoutBefore !== JSON.stringify(this.state())) return '窓の配置';
    return '';
  }

  reject(id: string): void {
    const p = this.proposals.find((x) => x.id === id);
    if (!p || p.status !== 'pending') return;
    p.status = 'rejected';
    this.onChange();
  }

  /** template を作る対象: 各ノードの構造シグネチャ */
  signatures(app: AppId): { node: NodeId; role: string; label?: string; sig: string }[] {
    const t = this.tree(app);
    return t.walk().map((n) => ({ node: n.id, role: n.role, label: n.label, sig: signature(t, n) }));
  }

  /** 展開済みの View Tree (veriss への lowering や検査用) */
  viewOf(app: AppId): { view: ViewNode; issues: ExpandIssue[] } {
    return expandTree(this.tree(app), this.source);
  }

  private source: TemplateSource = (node, sig) => {
    const e = this.cache.lookup(sig);
    return e ? { template: e.template, from: 'cache' } : { template: defaultTemplate(node), from: 'default' };
  };

  // ---- 描画 ----
  frame(width: number, height: number, now: number = Date.now()): Frame {
    const dt = this.lastNow ? Math.min(0.064, Math.max(0, (now - this.lastNow) / 1000)) : 0;
    this.lastNow = now;
    const sizeKey = `${width}x${height}`;
    const resized = sizeKey !== this.lastSize;
    this.lastSize = sizeKey;
    this.size = { w: width, h: height };
    this.area = this.areaFor(this.minimized.length);

    const ops: DrawOp[] = [['rect', { x: 0, y: 0, w: width, h: height, fill: 'bg' }]];
    this.hits = [];
    this.readHits = [];
    this.titles.clear();
    this.titleButtons = [];
    this.tabRects = [];
    const windows: WindowInfo[] = [];
    const textAreas: Frame['textAreas'] = [];
    let ime: ImeToHost = { t: 'ime-disable' };
    let animating = false;
    const resizes: { w: Win; node: NodeId; cols: number; rows: number }[] = [];
    const snap = !this.animations || resized || this.snapTiles;
    this.snapTiles = false;

    // ライブプレビュー: ドラッグ中は、落とした後の配置へほかの窓が動いて場所を空ける
    const g = this.drag?.active ? this.drag : null;
    const live = !!(g && g.valid && g.next && g.drop && (g.drop.kind === 'insert' || (this.previewMode === 'live' && g.drop.kind !== 'tab')));
    const shownTree = live ? g!.next! : this.tiles;
    const { tiles: targets, dividers } = computeRects(shownTree, this.area, GAP);
    const placementDrag = this.placementDrag?.active ? this.placementDrag : null;
    if (resized && placementDrag) {
      placementDrag.rect = fitWindow(placementDrag.rect, this.area, this.minimumWindowSize(placementDrag.app).h);
      if (placementDrag.snap?.kind === 'space') placementDrag.snap = null;
    }
    const zoomed = placementDrag?.fromMaximized ? null : this.zoomed;
    const manual = !live && (this.placements.length > 0 || placementDrag);
    const placements = placementDrag ? this.currentPlacements() : this.placements;
    if (manual) for (const { app, rect, attached } of placements) {
      if (targets.has(app)) targets.set(app, fitWindow(rect, this.area, attached === false ? this.minimumWindowSize(app).h : undefined));
    }
    if (placementDrag) targets.set(placementDrag.app, placementDrag.rect);
    this.dividers = live || manual ? [] : dividers;

    const ghosts = new Map<string, Map<NodeId, number>>();
    for (const p of this.proposals.filter((p) => p.status === 'pending'))
      p.steps.forEach((s, i) => {
        if (isLayoutStep(s)) return;
        if (!ghosts.has(s.app)) ghosts.set(s.app, new Map());
        ghosts.get(s.app)!.set(s.target, i + 1);
      });

    const dragging = g?.app ?? null;
    const arranged = leaves(shownTree);
    const stacked = manual ? placements.filter(p => targets.has(p.app)).map(p => p.app) : [];
    const stackIds = new Set(stacked);
    const order = stacked.length ? [...arranged.filter(app => !stackIds.has(app)), ...stacked] : arranged;
    // ズーム中の窓、ドラッグ中の窓は最後に描く (下に隠れない)
    const foreground = zoomed ?? dragging ?? (manual ? this.focusedWindow : null);
    const last = foreground && order.includes(foreground) ? foreground : null;
    const paintOrder = last ? [...order.filter((a) => a !== last), last] : order;
    let dragTitle = dragging ? this.titleOf(dragging) : '';
    for (const app of paintOrder) {
      const w = this.win(app);
      // ライブプレビュー中、運んでいる窓は青いプレビューが代わりに示す
      if (live && app === dragging) continue;
      const target = zoomed === app ? this.area : targets.get(app)!;
      let a = this.anims.get(app);
      if (!a) this.anims.set(app, (a = new AnimatedRect(target, TILE_SPRING)));
      a.target = target;
      if (snap || this.placingWindow) a.snap();
      const settled = a.step(dt);
      animating ||= !settled;
      const tile = a.value;
      const i = this.wins.indexOf(w);
      const { view, issues } = expandTree(w.tree, this.source);
      const border = this.freePlacement && !zoomed ? RESIZE_BORDER : 0;
      const visibleHeight = Math.min(tile.h, this.area.y + this.area.h - tile.y);
      const content = { x: tile.x + border, y: tile.y + TITLE_H, w: Math.max(0, tile.w - 2 * border), h: Math.max(0, visibleHeight - TITLE_H - border) };
      this.tileRects.set(app, tile);
      // スクロール: 中身が窓より高ければ、ホイールで動かせる
      const sp = this.scrollOf(app);
      const previousOffset = sp.x;
      const layoutWidth = Math.min(content.w, w.app.contentWidth ?? content.w);
      const layoutX = content.x + (content.w - layoutWidth) / 2;
      const layoutAt = () => layout(view, layoutWidth, this.measure, { x: layoutX, y: content.y - sp.x }, content.h);
      let lo = layoutAt();
      const max = Math.max(0, lo.height - content.h);
      if (w.app.followScrollEnd && sp.target === (this.scrollMax.get(app) ?? 0) && sp.target !== max) {
        sp.target = max;
        sp.snap();
      }
      this.scrollMax.set(app, max);
      if (sp.target > max) sp.target = max;
      if (this.revealFocus && i === this.focusedWin && w.tree.focus) {
        // フォーカスした要素が画面外なら、見える位置まで送る (AccessKit の scrollIntoView に当たる)
        const find = (l: typeof lo.root): Rect | null => (l.view.kind === 'widget' && l.view.node.id === w.tree.focus ? l.rect : l.children.map(find).find(Boolean) ?? null);
        const r = find(lo.root);
        if (r) {
          const top = r.y + sp.x - content.y;
          if (top < sp.target) sp.target = Math.max(0, top - 8);
          else if (top + r.h > sp.target + content.h) sp.target = Math.min(max, top + r.h - content.h + 8);
        }
        this.revealFocus = false;
      }
      if (snap || !this.animations) sp.snap();
      animating ||= !sp.step(dt);
      if (sp.x !== previousOffset) lo = layoutAt();
      if (zoomed !== app) this.minWidths.set(app, lo.minWidth + 2 * border);
      // 窓が止まっていれば、端末の画面に使える桁と行を知らせる (アニメーション中・ドラッグ中は知らせない)
      if (settled && app !== dragging && w.app.onResize) gridFits(lo.root, content.h - lo.height, (node, cols, rows) => resizes.push({ w, node, cols, rows }));
      const focused = i === this.focusedWin;
      const edit = focused ? this.activeEditor() : null;
      const selection = this.readSelection?.app === app ? selectedRanges(w.tree, this.readSelection) : undefined;
      const pt = paint(lo.root, { focus: focused && !selection ? w.tree.focus : null, edit, preedit: focused ? this.preedit : '', preeditCursor: this.preeditCursor,
        ghosts: ghosts.get(app) ?? new Map(), selection }, this.measure, content);
      const title = this.titleOf(app);

      const dim = app === dragging;
      if (dim) ops.push(['layer', { alpha: 0.4 }]);
      if (visibleHeight < tile.h) ops.push(['clip', { ...tile, h: Math.max(0, visibleHeight) }]);
      ops.push(['rect', { ...tile, radius: 10, fill: 'surface', stroke: focused ? 'accent' : 'border', lineWidth: focused ? 2 : 1 }]);
      ops.push(['clip', tile]);
      const hidden = zoomed && zoomed !== app;
      if (this.freePlacement) {
        const rect = { x: tile.x + 3, y: tile.y + 3, w: 24, h: 24 };
        const floating = this.isFloating(app);
        const x = rect.x + 6, y = rect.y + 5;
        const hot = inside(rect, this.hover.x, this.hover.y);
        const fill = floating || hot ? 'bg' : 'surface';
        const stroke = floating || hot ? 'accent' : 'muted';
        if (floating || hot) ops.push(['rect', { ...rect, radius: 5, fill }]);
        ops.push(['rect', { x: x + (floating ? 8 : 3), y: y + (floating ? 0 : 1), w: 6, h: 9, radius: 3, stroke, lineWidth: 1.4 }]);
        ops.push(['rect', { x, y: y + 6, w: 12, h: 9, radius: 2, fill, stroke, lineWidth: 1.4 }]);
        ops.push(['rect', { x: x + 5, y: y + 9, w: 2, h: 3, radius: 1, fill: stroke }]);
        if (!hidden && !dim) this.titleButtons.push({ app, op: { type: 'toggle-floating' }, rect });
      } else {
        for (let r = 0; r < 3; r++)
          for (let c = 0; c < 2; c++) ops.push(['rect', { x: tile.x + 12 + c * 4, y: tile.y + 10 + r * 4, w: 2, h: 2, radius: 1, fill: 'muted' }]);
      }
      const closable = this.wins.length - this.minimized.length > 1;
      const controls: { glyph: string; op: LayoutOp }[] = [
        ...(closable ? [{ glyph: '−', op: { type: 'minimize' as const, app } }] : []),
        { glyph: zoomed === app ? '❐' : '□', op: { type: 'zoom', app: zoomed === app ? null : app } },
        ...(closable ? [{ glyph: '×', op: { type: 'close' as const, app } }] : []),
      ];
      const right = tile.x + tile.w - 4 - controls.length * 24;
      const titleWidth = Math.max(0, right - tile.x - 26);
      ops.push(['clip', { x: tile.x + 26, y: tile.y, w: titleWidth, h: TITLE_H }]);
      const group = groupOf(shownTree, app);
      if (group?.tabs) {
        // タブ: 表に出ているものを強調。タブを掴めばその窓だけを運べる
        let tx = tile.x + 26;
        for (const tabApp of group.tabs) {
          const label = this.titleOf(tabApp);
          const tw = Math.min(140, this.measure(label, 12, 600) + 20);
          const r = { x: tx, y: tile.y + 4, w: tw, h: TITLE_H - 8 };
          const on = tabApp === app;
          if (on) ops.push(['rect', { ...r, radius: 6, fill: 'bg' }]);
          ops.push(['text', { x: r.x + 10, y: r.y + r.h / 2, str: label, size: 12, weight: 600, color: on ? 'text' : 'muted' }]);
          const hit = intersect(r, { x: tile.x + 26, y: tile.y, w: titleWidth, h: TITLE_H });
          if (!hidden && !dim && hit) this.tabRects.push({ app: tabApp, rect: hit });
          tx += tw + 4;
        }
      } else ops.push(['text', { x: tile.x + 28, y: tile.y + TITLE_H / 2, str: title, size: 12, weight: 600, color: 'muted' }]);
      ops.push(['pop']);
      for (const [index, { glyph, op }] of controls.entries()) {
        const rect = { x: right + index * 24, y: tile.y + 4, w: 22, h: 22 };
        const hot = inside(rect, this.hover.x, this.hover.y);
        if (hot) ops.push(['rect', { ...rect, radius: 5, fill: 'bg' }]);
        ops.push(['text', { x: rect.x + 5, y: rect.y + 11, str: glyph, size: 15, weight: 600, color: hot ? 'text' : 'muted' }]);
        if (!hidden && !dim) this.titleButtons.push({ app, op, rect });
      }
      if (!zoomed && lo.overflow.length && settled) {
        const long = `はみ出し: 最小 ${lo.minWidth}px > 幅 ${Math.floor(content.w)}px`;
        const fits = this.measure(long, 11, 600) + 12 + 110 < tile.w;
        const msg = fits ? long : `${lo.minWidth}px 必要`;
        const mw = this.measure(msg, 11, 600) + 12;
        ops.push(['rect', { x: right - mw, y: tile.y + 6, w: mw, h: 18, radius: 9, fill: 'danger' }]);
        ops.push(['text', { x: right - mw + 6, y: tile.y + 15, str: msg, size: 11, weight: 600, color: 'accentText' }]);
      }
      ops.push(['pop']);
      ops.push(['clip', content]);
      ops.push(...pt.ops);
      if (max > 0) {
        // スクロールバー (中身に重ねる。幅を取らない overlay 型)
        const th = Math.max(24, (content.h * content.h) / lo.height);
        const ty = content.y + ((content.h - th) * sp.x) / max;
        ops.push(['layer', { alpha: 0.5 }]);
        ops.push(['rect', { x: content.x + content.w - 7, y: ty + 2, w: 4, h: th - 4, radius: 2, fill: 'muted' }]);
        ops.push(['pop']);
      }
      ops.push(['pop']);
      if (visibleHeight < tile.h) ops.push(['pop']);
      if (dim) ops.push(['pop']);
      if (!hidden) this.titles.set(app, { x: tile.x, y: tile.y, w: Math.max(0, right - tile.x), h: TITLE_H });
      // 窓の中身の矩形で切る (隣の窓にはみ出した部分や、タイトルバーの裏に隠れた部分は押せない)
      if (!dim && !hidden) for (const block of pt.selectable) {
        const visible = intersect(block.rect, content);
        if (visible) this.readHits.push({ app, block, visible });
      }
      if (!dim && !hidden)
        for (const hit of pt.hits) {
          const r = intersect(hit.rect, content);
          if (!r) continue;
          this.hits.push({ app, hit: { ...hit, rect: r } });
          if (hit.widget === 'textField') {
            const node = w.tree.get(hit.node);
            if (node?.multiline && node.actions?.includes('setValue')) textAreas.push({ app, node, rect: r });
          }
        }
      if (edit && pt.caret && w.tree.focus && !hidden) {
        ime = { t: 'ime-enable', node: w.tree.focus, surrounding: edit.value, cursor: edit.cursor, anchor: edit.anchor, caret: pt.caret };
      }
      windows.push({ app, title, tile, content: hidden ? null : content, minWidth: lo.minWidth, overflow: settled && zoomed !== app ? lo.overflow : [], issues });
    }
    if (!zoomed)
      for (const d of this.dividers) {
        const c = d.dir === 'row' ? { x: d.rect.x + GAP / 2 - 1, y: d.rect.y + d.rect.h / 2 - 20, w: 2, h: 40 } : { x: d.rect.x + d.rect.w / 2 - 20, y: d.rect.y + GAP / 2 - 1, w: 40, h: 2 };
        ops.push(['rect', { ...c, radius: 1, fill: 'border' }]);
      }

    // ドック: 最小化した窓の札。押すと元に戻る
    this.chips = [];
    const dock = this.dockRect(this.minimized.length);
    if (dock) {
      ops.push(['rect', { ...dock, radius: 10, fill: 'surface', stroke: 'border' }]);
      let cx = dock.x + 8;
      const count = Math.min(this.minimized.length, Math.max(0, Math.floor((dock.w - 16) / 34)));
      const maxChipWidth = (dock.w - 16 - 6 * (count - 1)) / Math.max(1, count);
      for (const app of this.minimized.slice(0, count)) {
        const label = this.titleOf(app);
        const cw = Math.min(160, maxChipWidth, this.measure(label, 12, 600) + 28);
        const r = { x: cx, y: dock.y + 6, w: cw, h: dock.h - 12 };
        ops.push(['rect', { ...r, radius: 8, fill: 'bg', stroke: 'border' }]);
        ops.push(['text', { x: r.x + 8, y: r.y + r.h / 2, str: this.fitText(label, cw - 16, 12, 600), size: 12, weight: 600, color: 'text' }]);
        this.chips.push({ app, rect: r });
        cx += cw + 6;
      }
    }
    // 最小化した直後の窓: 札へ縮みながら消える
    for (const [app, l] of this.leaving) {
      const chip = this.chips.find((c) => c.app === app)?.rect ?? dock ?? { x: width / 2, y: height, w: 0, h: 0 };
      l.rect.target = chip;
      l.alpha.target = 0;
      if (!this.animations) {
        l.rect.snap();
        l.alpha.snap();
      }
      const done = l.rect.step(dt) && l.alpha.step(dt);
      const r = l.rect.value;
      const al = Math.max(0, Math.min(1, l.alpha.x));
      if (al > 0.01) {
        ops.push(['layer', { alpha: al }]);
        ops.push(['rect', { ...r, radius: 10, fill: 'surface', stroke: 'border' }]);
        if (r.w > 60) ops.push(['text', { x: r.x + 12, y: r.y + Math.min(15, r.h / 2), str: this.titleOf(app), size: 12, weight: 600, color: 'muted' }]);
        ops.push(['pop']);
      }
      if (done) this.leaving.delete(app);
      else animating = true;
    }

    // agent のレイアウト提案: 実行後の配置を破線で示す (承認するまで何も動かない)
    for (const p of this.proposals.filter((p) => p.status === 'pending' && p.steps.some(isLayoutStep))) {
      let st: LayoutState | string = this.state();
      for (const s of p.steps) if (isLayoutStep(s) && typeof st !== 'string') st = this.simulate(st, s.op);
      if (typeof st === 'string') continue;
      const proposedArea = this.areaFor(st.minimized.length);
      const fin = computeRects(st.tiles, proposedArea, GAP).tiles;
      for (const p of st.placements ?? []) if (fin.has(p.app)) fin.set(p.app, fitWindow(p.rect, proposedArea));
      for (const [app, r] of fin) {
        const cur = targets.get(app);
        const rr = st.zoomed === app ? this.areaFor(st.minimized.length) : r;
        if (cur && Math.abs(cur.x - rr.x) + Math.abs(cur.y - rr.y) + Math.abs(cur.w - rr.w) + Math.abs(cur.h - rr.h) < 2) continue;
        ops.push(['rect', { ...rr, radius: 10, stroke: 'ghost', dash: true, lineWidth: 2 }]);
        const grp = groupOf(st.tiles, app);
        const names = (grp?.tabs ?? [app]).map((a) => this.titleOf(a)).join(' + ');
        const isNew = !this.wins.some((w) => w.app.id === app);
        const label = isNew ? `${p.id}: 新しい窓 ${this.titleOf(app)}` : `${p.id}: ${names}${grp?.tabs ? ' (タブ)' : ''} → ここ`;
        const lw = this.measure(label, 12, 600) + 20;
        ops.push(['rect', { x: rr.x + rr.w / 2 - lw / 2, y: rr.y + rr.h / 2 - 13, w: lw, h: 26, radius: 13, fill: 'ghost' }]);
        ops.push(['text', { x: rr.x + rr.w / 2 - lw / 2 + 10, y: rr.y + rr.h / 2, str: label, size: 12, weight: 600, color: 'accentText' }]);
      }
      for (const app of st.minimized.filter((a) => !this.minimized.includes(a))) {
        const cur = targets.get(app);
        if (!cur) continue;
        // 「最小化される」は窓の上端 (タイトルバーの下) に出し、中央の配置ラベルと重ねない
        const label = `${p.id}: ${this.titleOf(app)} は最小化される`;
        const lw = this.measure(label, 12, 600) + 20;
        ops.push(['rect', { x: cur.x + 10, y: cur.y + TITLE_H + 6, w: lw, h: 24, radius: 12, fill: 'ghost' }]);
        ops.push(['text', { x: cur.x + 20, y: cur.y + TITLE_H + 18, str: label, size: 12, weight: 600, color: 'accentText' }]);
      }
    }

    // ドラッグ中に現れる「最小化」の受け口
    {
      const s1 = this.animations ? this.pill.step(dt) : (this.pill.snap(), true);
      animating ||= !s1;
      const al = Math.max(0, Math.min(1, this.pill.x));
      if (al > 0.01 && !dock) {
        const r = this.dropDock();
        const hot = g?.drop?.kind === 'minimize';
        ops.push(['layer', { alpha: al }]);
        if (hot && !g!.valid) r.w = Math.max(r.w, this.measure(g!.reason, 12, 600) + 32);
        ops.push(['rect', { ...r, radius: r.h / 2, fill: hot ? (g!.valid ? 'accent' : 'danger') : 'surface', stroke: hot ? (g!.valid ? 'accent' : 'danger') : 'border', lineWidth: 1.5 }]);
        const label = hot ? (g!.valid ? '離すと最小化' : g!.reason) : '▾ ここで最小化';
        ops.push(['text', { x: r.x + r.w / 2 - this.measure(label, 12, 600) / 2, y: r.y + r.h / 2, str: label, size: 12, weight: 600, color: hot ? 'accentText' : 'muted' }]);
        ops.push(['pop']);
      }
    }

    // ドロップ先のプレビュー (青。最小幅を下回る分割は赤)
    const p = this.preview;
    if (p) {
      if (!g || !g.drop) p.alpha.target = 0;
      if (!this.animations) {
        p.rect.snap();
        p.alpha.snap();
      }
      const s1 = p.rect.step(dt);
      const s2 = p.alpha.step(dt);
      animating ||= !(s1 && s2);
      const alpha = Math.max(0, Math.min(1, p.alpha.x));
      if (alpha > 0.01) {
        const r = p.rect.value;
        const color = p.valid ? 'accent' : 'danger';
        ops.push(['layer', { alpha: (live ? 0.3 : 0.22) * alpha }]);
        ops.push(['rect', { ...r, radius: 10, fill: color }]);
        ops.push(['pop']);
        ops.push(['layer', { alpha }]);
        ops.push(['rect', { ...r, radius: 10, stroke: color, lineWidth: 2 }]);
        if (p.label && r.w > 60 && r.h > 30) {
          const lw = this.measure(p.label, 12, 600) + 20;
          // ラベルは canvas の内側に収める
          const lx = Math.max(this.area.x + 4, Math.min(r.x + r.w / 2 - lw / 2, this.area.x + this.area.w - lw - 4));
          const ly = r.y + r.h / 2 - 13;
          ops.push(['rect', { x: lx, y: ly, w: lw, h: 26, radius: 13, fill: color }]);
          ops.push(['text', { x: lx + 10, y: ly + 13, str: p.label, size: 12, weight: 600, color: 'accentText' }]);
        }
        ops.push(['pop']);
      } else if (!this.drag) this.preview = null;
    }

    // ポインタに付いてくる窓の札
    if (g) {
      dragTitle ||= this.titleOf(g.app);
      const w = Math.min(220, this.measure(dragTitle, 12, 600) + 24);
      // 札は canvas の内側に収める (右端・下端ではポインタの左上に回す)
      const bx = g.x + 10 + w > width - 4 ? g.x - 10 - w : g.x + 10;
      const by = g.y + 12 + 30 > height - 4 ? g.y - 12 - 30 : g.y + 12;
      ops.push(['layer', { alpha: 0.95 }]);
      ops.push(['rect', { x: bx, y: by, w, h: 30, radius: 8, fill: 'surface', stroke: g.drop && !g.valid ? 'danger' : 'accent', lineWidth: 1.5 }]);
      ops.push(['text', { x: bx + 12, y: by + 15, str: dragTitle, size: 12, weight: 600, color: 'text' }]);
      ops.push(['pop']);
    }

    this.windowStack = windows;
    let cursor: Frame['cursor'] = 'default';
    const hv = this.hover;
    const div = this.dividerDrag ?? this.dividers.find((d) => inside(grow(d.rect, 3), hv.x, hv.y));
    const top = this.windowAt(hv.x, hv.y);
    const edge = this.placementDrag ? this.placementDrag.edge : !zoomed && top && this.isFloating(top.app) ? resizeEdge(top.tile, hv.x, hv.y) : undefined;
    if (this.placingWindow && !edge) cursor = 'grabbing';
    else if (this.noticeRects.some(n => inside(n.rect, hv.x, hv.y))) cursor = 'pointer';
    else if (!this.placingWindow && !g && this.titleButtons.some(b => (!top || b.app === top.app) && inside(b.rect, hv.x, hv.y))) cursor = 'pointer';
    else if (edge) cursor = edge === 'n' || edge === 's' ? 'row-resize' : edge === 'e' || edge === 'w' ? 'col-resize' : edge === 'nw' || edge === 'se' ? 'nwse-resize' : 'nesw-resize';
    else if (g) cursor = g.drop && !g.valid ? 'not-allowed' : 'grabbing';
    else if (div && !zoomed) cursor = div.dir === 'row' ? 'col-resize' : 'row-resize';
    else if (this.chips.some((c) => inside(c.rect, hv.x, hv.y))) cursor = 'pointer';
    else if ([...this.titles].some(([id, r]) => (!this.freePlacement || this.isFloating(id)) && (!top || id === top.app) && inside(r, hv.x, hv.y))) cursor = 'grab';
    else if (this.selectingRead || this.readHit(top?.app, hv.x, hv.y)) cursor = 'text';
    else if (this.hits.some(h => (!top || h.app === top.app) && inside(h.hit.rect, hv.x, hv.y))) cursor = 'pointer';

    // ワークスペースの札 (右下。窓のタイトルバーの × と重ならないように。窓より上に描く)
    if (this.badge) {
      const bw = Math.ceil(this.measure(this.badge, 12, 600)) + 24;
      ops.push(['rect', { x: width - bw - 12, y: height - 34, w: bw, h: 24, radius: 12, fill: 'ghost' }]);
      ops.push(['text', { x: width - bw, y: height - 22, str: this.badge, size: 12, weight: 600, color: 'accentText' }]);
    }

    const placementSnap = placementDrag?.snap;
    if (placementSnap) {
      const rect = placementSnap.kind === 'maximize' ? this.area : placementSnap.rect;
      if (placementSnap.kind === 'space') {
        ops.push(['layer', { alpha: 0.22 }]);
        ops.push(['rect', { ...rect, radius: 10, fill: 'accent' }]);
        ops.push(['pop']);
      }
      ops.push(['rect', { ...rect, radius: 10, stroke: 'accent', dash: true, lineWidth: 2 }]);
    }

    // 通知 (いちばん上の層。アプリの描画は窓の中に切られているので、ここには届かない)
    const nt = this.drawNotices(ops, width, now);
    animating ||= nt.animating;

    // 描き終えてから知らせる (アプリが木を更新すると、次のフレームで反映される)
    for (const r of resizes) {
      const key = `${r.w.app.id}/${r.node}`;
      const v = `${r.cols}x${r.rows}`;
      if (this.gridSent.get(key) === v) continue;
      this.gridSent.set(key, v);
      r.w.app.onResize!(r.node, r.cols, r.rows);
    }
    return { ops, ime, windows, textAreas, overlays: this.noticeRects.map(n => n.rect), animating, cursor, wakeAt: nt.wakeAt };
  }

  /** 右上に新着順でアプリごとのバナーを並べる。確認前の通知は一覧に残る。 */
  private drawNotices(ops: DrawOp[], width: number, now: number): { animating: boolean; wakeAt?: number } {
    const all = this.notices();
    this.noticeRects = [];
    const ids = new Set(all.map((n) => n.id));
    for (const id of this.noticeSeen.keys()) if (!ids.has(id)) this.noticeSeen.delete(id);
    const shown: DesktopNotification[] = [];
    for (const n of all) {
      if (!this.noticeSeen.has(n.id)) this.noticeSeen.set(n.id, now);
      const age = now - this.noticeSeen.get(n.id)!;
      if (age < NOTICE_MS) shown.push(n);
    }
    let animating = false;
    let wakeAt: number | undefined;
    const w = Math.min(NOTICE_W, width - 24);
    if (w < 120) return { animating };
    const x = width - w - 12;
    let top = this.area.y + 4;
    for (const { app, count, notifications } of groupNotifications(shown).slice(0, NOTICE_MAX)) {
      const n = notifications[0];
      const age = now - this.noticeSeen.get(n.id)!;
      const h = n.body ? 72 : 52;
      const y = top;
      if (y + h > this.area.y + this.area.h) break;
      top = y + h + 8;
      const alpha = Math.min(1, age / NOTICE_FADE_IN, (NOTICE_MS - age) / NOTICE_FADE_OUT);
      if (age < NOTICE_FADE_IN || NOTICE_MS - age < NOTICE_FADE_OUT) animating = true;
      else wakeAt = Math.min(wakeAt ?? Infinity, now + (NOTICE_MS - NOTICE_FADE_OUT - age));
      if (count > 1) {
        const oldest = notifications.at(-1)!;
        wakeAt = Math.min(wakeAt ?? Infinity, this.noticeSeen.get(oldest.id)! + NOTICE_MS);
      }
      const rect = { x, y, w, h };
      const close = { x: x + w - 28, y: y + 6, w: 22, h: 22 };
      ops.push(['layer', { alpha: Math.max(0, alpha) }]);
      ops.push(['rect', { ...rect, radius: 10, fill: 'surface', stroke: 'accent', lineWidth: 1.5 }]);
      const tw = w - 24 - 26;
      const source = text(`${n.source} からの通知`, `Notification from ${n.source}`);
      const extra = count > 1 ? ` +${count - 1}` : '';
      ops.push(['text', { x: x + 12, y: y + 16, str: this.fitText(source, tw - this.measure(extra, 12, 600), 12, 600) + extra, size: 12, weight: 600, color: 'muted' }]);
      ops.push(['text', { x: x + 12, y: y + 36, str: this.fitText(n.title, tw, 14, 600), size: 14, weight: 600, color: 'text' }]);
      if (n.body) ops.push(['text', { x: x + 12, y: y + 56, str: this.fitText(n.body, w - 24, 13, 400), size: 13, weight: 400, color: 'text' }]);
      const hot = inside(close, this.hover.x, this.hover.y);
      if (hot) ops.push(['rect', { ...close, radius: 6, fill: 'bg' }]);
      ops.push(['text', { x: close.x + 6, y: close.y + 11, str: '×', size: 15, weight: 600, color: hot ? 'text' : 'muted' }]);
      ops.push(['pop']);
      this.noticeRects.push({ id: n.id, rect, close, window: n.window, group: count > 1 ? app : undefined });
    }
    return { animating, wakeAt };
  }

  /** 幅に収まらなければ末尾を … にする (改行は空白にする) */
  private fitText(str: string, w: number, size: number, weight: number): string {
    const s = str.replace(/\s+/g, ' ');
    if (this.measure(s, size, weight) <= w) return s;
    const cs = [...s];
    let lo = 0;
    let hi = cs.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (this.measure(cs.slice(0, mid).join('') + '…', size, weight) <= w) lo = mid;
      else hi = mid - 1;
    }
    return cs.slice(0, lo).join('') + '…';
  }
}

const DOCK_H = 40;
const MIN_CONTENT_H = 80;

function describeOp(op: LayoutOp): string {
  switch (op.type) {
    case 'move':
      return `move ${op.app}: ${describeDrop(op.drop)}`;
    case 'zoom':
      return op.app ? `zoom ${op.app}` : 'unzoom';
    case 'minimize':
      return `minimize ${op.app}`;
    case 'restore':
      return `restore ${op.app}`;
    case 'equalize':
      return 'equalize';
    case 'launch':
      return `launch ${op.app}`;
    case 'close':
      return `close ${op.app}`;
  }
}

function nodeAtPath(t: TileNode, path: number[]): TileNode | null {
  let n: TileNode = t;
  for (const h of path) {
    if (n.kind !== 'split') return null;
    n = h === 0 ? n.a : n.b;
  }
  return n;
}

function mapGroup(t: TileNode, app: AppId, f: (l: Extract<TileNode, { kind: 'leaf' }>) => TileNode): TileNode {
  if (t.kind === 'leaf') return t.app === app ? f(t) : t;
  return { ...t, a: mapGroup(t.a, app, f), b: mapGroup(t.b, app, f) };
}

function grow(r: Rect, d: number): Rect {
  return { x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d };
}

function inside(r: Rect, x: number, y: number) {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

const LAYOUT_OPS = ['move', 'zoom', 'minimize', 'restore', 'equalize', 'launch', 'close'];
/** 提案の手順の形 (型) の検査。中身 (ノードがあるか、action を公開しているか) は propose が確かめる */
function stepShapeError(s: unknown, i: number): string | null {
  if (typeof s !== 'object' || s === null || Array.isArray(s)) return `steps[${i}]: object が必要`;
  const o = s as Record<string, unknown>;
  if (o.kind === 'layout') {
    const op = o.op as Record<string, unknown> | null;
    if (typeof op !== 'object' || op === null || !LAYOUT_OPS.includes(op.type as string)) return `steps[${i}].op.type: ${LAYOUT_OPS.join(' | ')}`;
    if ('app' in op && op.app !== null && typeof op.app !== 'string') return `steps[${i}].op.app: 文字列`;
    return null;
  }
  for (const k of ['app', 'target', 'action'] as const) if (typeof o[k] !== 'string') return `steps[${i}].${k}: 文字列`;
  if (o.data !== undefined && typeof o.data !== 'string') return `steps[${i}].data: 文字列`;
  return null;
}

/**
 * 端末の画面 (terminal widget) に使える桁と行。横は部品の幅、縦は今の高さに窓の余り (足りなければ負) を足した高さ。
 * 行を変えると部品の高さが変わり、余りがその分だけ減るので、次のフレームで行が落ち着く
 */
function gridFits(root: LaidOut, slack: number, out: (node: NodeId, cols: number, rows: number) => void): void {
  const visit = (l: LaidOut) => {
    if (l.view.kind === 'widget' && l.view.widget === 'terminal') {
      const cols = Math.max(20, Math.floor((l.rect.w - 2 * M.termPad) / M.termCell));
      const rows = Math.max(4, Math.floor((l.rect.h - 2 * M.termPad + slack) / M.termLine));
      out(l.view.node.id, cols, rows);
    }
    l.children.forEach(visit);
  };
  visit(root);
}
