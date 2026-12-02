import type { App } from './app.ts';
import type { AppManifest, AppServices } from '../platform/types.ts';
import type { ActionRequest, SemanticNode, TreeUpdate } from '../protocol.ts';

type Entry = { name: string; directory: boolean };
type OpenFile = { disk: string; path: string };
type SavedFile = OpenFile & { draft?: { version: string; value: string } };
export interface DocumentFiles {
  disk: string;
  list(path: string): Promise<Entry[]>;
  mkdir(path: string): Promise<void>;
  read(path: string): Promise<{ value: string; version: string }>;
  write(path: string, value: string, expected: string): Promise<string>;
}

const button = (id: string, label: string, disabled = false, sensitive = false): SemanticNode =>
  ({ id, role: 'button', label, disabled, sensitive, actions: ['focus', 'click'] });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const nameOf = (path: string) => path.split('/').at(-1);
const pathIn = (directory: string, name: string) => (directory === '/' ? '' : directory) + '/' + name;
const pageSize = 60;

function semanticApp(id: string, title: () => string, render: () => SemanticNode[], action: (req: ActionRequest) => void, mounted?: () => void) {
  let emit: ((update: TreeUpdate) => void) | undefined;
  let sent = new Set<string>(), focus: string | null = null;
  function publish() {
    if (!emit) return;
    const children = render();
    const nested = new Set(children.flatMap(node => node.children ?? []));
    const roots = children.filter(node => !nested.has(node.id)).map(node => node.id);
    const nodes: SemanticNode[] = [{ id: 'root', role: 'x-window', label: title(), children: roots }, ...children];
    const next = new Set(nodes.map(n => n.id));
    if (focus && !next.has(focus)) focus = null;
    emit({ t: 'tree-update', app: id, root: 'root', focus, nodes, remove: [...sent].filter(id => !next.has(id)) });
    sent = next;
  }
  return {
    publish,
    app: {
      id,
      start(send) { emit = send; publish(); mounted?.(); },
      stop() { emit = undefined; },
      onAction(req) {
        if (req.action === 'focus') {
          focus = req.target;
          publish();
        } else action(req);
      },
    } satisfies App,
  };
}

export function documentApps(host: {
  connect(): Promise<DocumentFiles>;
  openEditor(): string;
  arrange(editorId: string): string;
}): AppManifest[] {
  let editor: ((file: OpenFile) => Promise<void>) | undefined;

  function manager(id: string): App {
    let directory = '/', entries: Entry[] = [], name = '', query = '', status = '', page = 0, busy = false;
    const matches = () => entries.filter(entry => entry.name.toLocaleLowerCase('ja').includes(query.toLocaleLowerCase('ja')));
    const view = semanticApp(id, () => 'ファイル', () => {
      const filtered = matches();
      const rows = filtered.slice(page * pageSize, (page + 1) * pageSize).map((entry, i) => button(
        'entry-' + (page * pageSize + i), entry.directory ? entry.name + '/' : entry.name, busy));
      return [
        { id: 'location', role: 'heading', label: '/data' + (directory === '/' ? '' : directory) },
        button('refresh', '更新', busy), button('up', '親フォルダーへ', busy || directory === '/'),
        { id: 'name', role: 'textbox', label: '新しい名前', value: name, disabled: busy, actions: ['focus', 'setValue'] },
        button('create-file', 'テキストファイルを作成', busy || !name, true),
        button('mkdir', 'フォルダーを作成', busy || !name, true),
        { id: 'search', role: 'textbox', label: 'このフォルダー内を検索', value: query, disabled: busy, actions: ['focus', 'setValue'] },
        { id: 'status', role: 'paragraph', label: query && !busy ? filtered.length + ' 件の検索結果' : status },
        { id: 'entries', role: 'list', label: 'ファイルとフォルダー', children: rows.map(entry => entry.id) },
        ...rows,
        ...(filtered.length > pageSize ? [
          button('prev', '前のページ', busy || page === 0),
          button('next', '次のページ', busy || (page + 1) * pageSize >= filtered.length),
        ] : []),
      ];
    }, req => {
      if (req.action === 'setValue' && req.target === 'name') { name = req.data ?? ''; view.publish(); return; }
      if (req.action === 'setValue' && req.target === 'search') {
        query = req.data ?? '';
        page = 0;
        view.publish();
        return;
      }
      if (req.action !== 'click' || busy) return;
      if (req.target === 'prev' || req.target === 'next') {
        page += req.target === 'prev' ? -1 : 1;
        view.publish();
        return;
      }
      void request(async fs => {
        switch (req.target) {
          case 'refresh': return list(fs, directory);
          case 'up': return list(fs, directory.slice(0, directory.lastIndexOf('/')) || '/');
          case 'mkdir':
          case 'create-file': {
            const basename = name.trim();
            if (!basename || basename.includes('/')) throw new Error('名前を 1 つ入力してください。');
            const path = pathIn(directory, basename);
            if (req.target === 'mkdir') await fs.mkdir(path);
            else await fs.write(path, '', '');
            name = '';
            await list(fs, directory);
            if (req.target === 'create-file') await open({ disk: fs.disk, path });
            return;
          }
          default: {
            const entry = matches()[Number(req.target.slice(6))];
            if (!entry || !req.target.startsWith('entry-')) return;
            const path = pathIn(directory, entry.name);
            if (entry.directory) await list(fs, path);
            else await open({ disk: fs.disk, path });
          }
        }
      });
    }, () => void request(fs => list(fs, directory)));

    async function list(fs: DocumentFiles, path: string) {
      const next = await fs.list(path);
      if (path !== directory) query = '';
      directory = path;
      entries = next.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'ja'));
      page = 0;
      status = entries.length ? entries.length + ' 件' : 'このフォルダーは空です。';
    }
    async function open(file: OpenFile) {
      const error = host.openEditor();
      if (error) throw new Error(error);
      await editor?.(file);
    }
    async function request(run: (fs: DocumentFiles) => Promise<void>) {
      if (busy) return;
      busy = true;
      status = 'ディスクを読み込んでいます…';
      view.publish();
      try { await run(await host.connect()); } catch (error) { status = message(error); }
      finally { busy = false; view.publish(); }
    }
    return view.app;
  }

  function createEditor(id: string, services: AppServices): App {
    let file: OpenFile | undefined, value = '', saved = '', version = '', busy = false, reading = false;
    let status = '', discard = false, closed = false;
    const view = semanticApp(id, () => file ? nameOf(file.path) ?? 'テキストエディター' : 'テキストエディター', () => [
      { id: 'path', role: 'heading', label: file ? '/data' + file.path : 'ファイルから文書を選んでください' },
      button('save', 'ディスクに保存', busy || !file || value === saved, true),
      button('reload', discard ? '編集を破棄して読み直す' : 'ディスクから読み直す', busy || !file, true),
      button('arrange', '端末と左右に並べる', !file),
      { id: 'status', role: 'paragraph', label: status || (file && value !== saved ? '未保存' : '') },
      ...(file ? [{ id: 'body', role: 'textbox', label: '文書本文', value, disabled: reading, multiline: true, saveTarget: 'save', actions: ['focus', 'setValue'] } satisfies SemanticNode] : []),
    ], req => {
      if (req.target === 'body' && req.action === 'setValue') {
        const next = req.data ?? '';
        if (new TextEncoder().encode(next).length > 128 * 1024) status = '編集できるテキストは 128 KiB までです。';
        else { value = next; status = ''; discard = false; persist(); }
        view.publish();
        return;
      }
      if (req.action !== 'click' || !file || busy) return;
      if (req.target === 'arrange') { status = host.arrange(id); view.publish(); return; }
      if (req.target === 'reload') {
        if (value !== saved && !discard) { discard = true; view.publish(); return; }
        void open(file, undefined, true).catch(error => { status = message(error); view.publish(); });
      }
      if (req.target === 'save' && value !== saved) void save(file);
    }, () => queueMicrotask(() => {
      if (closed || file || busy) return;
      const state = services.storage.get('document');
      if (!state.ok || !state.value) return;
      try {
        const last = JSON.parse(state.value) as SavedFile;
        if (typeof last.disk === 'string' && typeof last.path === 'string') {
          void open(last, last.draft).catch(error => { status = message(error); view.publish(); });
        }
      } catch (error) { status = message(error); view.publish(); }
    }));

    function persist() {
      if (file && !closed) services.storage.set('document', JSON.stringify({
        ...file, ...(value === saved ? {} : { draft: { version, value } }),
      } satisfies SavedFile));
    }
    async function connection(disk: string) {
      const fs = await host.connect();
      if (fs.disk !== disk) throw new Error('文書のディスク「' + disk + '」を選び、Linux を起動してください。');
      return fs;
    }
    async function open(next: OpenFile, draft?: SavedFile['draft'], reload = false) {
      if (busy) throw new Error('ディスクの処理が完了してから開いてください。');
      if (!reload && file?.path === next.path && file.disk === next.disk) return;
      if (!reload && value !== saved) throw new Error('編集中の文書を保存してから次のファイルを開いてください。');
      reading = busy = true;
      status = '文書を読み込んでいます…';
      view.publish();
      try {
        const data = await (await connection(next.disk)).read(next.path);
        file = { disk: next.disk, path: next.path };
        saved = data.value;
        value = draft?.value ?? saved;
        version = draft?.version ?? data.version;
        discard = false;
        status = draft && version !== data.version ? 'ディスク上の文書が変更されています。下書きを復元しました。' : '';
        persist();
      } catch (error) {
        status = message(error);
        throw error;
      } finally { reading = busy = false; view.publish(); }
    }
    async function save(target: OpenFile) {
      const sent = value;
      busy = true;
      status = '保存中…';
      view.publish();
      try {
        version = await (await connection(target.disk)).write(target.path, sent, version);
        saved = sent;
        status = value === saved ? 'ディスクに保存しました。' : '未保存の編集があります。';
        persist();
      } catch (error) { status = message(error); }
      finally { busy = false; view.publish(); }
    }

    const load = (next: OpenFile) => open(next);
    editor = load;
    return {
      ...view.app,
      stop() {
        closed = true;
        view.app.stop();
        if (editor === load) editor = undefined;
      },
    };
  }

  return [
    { id: 'files', title: 'ファイル', description: 'Linux の永続ディスクを開く', kind: 'js', capabilities: [], multiInstance: false, humanOnly: true, create: manager },
    { id: 'editor', title: 'テキストエディター', description: '永続ディスク上の UTF-8 文書を編集する', kind: 'js', capabilities: ['storage'], multiInstance: false, humanOnly: true, create: createEditor },
  ];
}
