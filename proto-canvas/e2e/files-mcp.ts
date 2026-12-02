import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';
import type { SemanticNode } from '../src/protocol.ts';
import type { ActionStep, AuditEntry, Proposal, Step } from '../src/shell.ts';

const url = new URL(process.argv[2] ?? 'http://127.0.0.1:4173/desktop/');
const port = 8130 + Math.floor(Math.random() * 500);
url.searchParams.set('mcp', `ws://127.0.0.1:${port}`);
const client = new Client({ name: 'files-e2e', version: '1.0.0' });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });

try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [new URL('../mcp/server.ts', import.meta.url).pathname],
    env: { MCP_WS_PORT: String(port) },
  }));
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  await page.goto(url.href);
  await page.waitForFunction(() => (window as unknown as { mcpStatus: string }).mcpStatus === 'MCP: 接続中');

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    const [{ text }] = result.content as { text: string }[];
    if (result.isError) throw new Error(text);
    return JSON.parse(text) as T;
  }
  const tree = async (app: string) => (await call<{ nodes: SemanticNode[] }[]>('get_tree', { app }))[0].nodes;
  const step = (app: string, node: SemanticNode | undefined, action: ActionStep['action'], data?: string): ActionStep => {
    assert.ok(node && node.actions?.includes(action), `${app}/${node?.id} must support ${action}`);
    return { app, target: node.id, action, data };
  };
  async function approved(intent: string, steps: Step[]) {
    const { id, status } = await call<Proposal>('propose', { intent, steps });
    assert.equal(status, 'pending');
    await page.locator(`#proposals button[data-op="approve"][data-id="${id}"]`).click();
    return call<{ status: Proposal['status']; log: AuditEntry[] }>('wait_proposal', { id, timeout_s: 15 });
  }

  const manifests = await call<{ id: string; workspaces: string[] }[]>('list_installed');
  assert.deepEqual(manifests.find(app => app.id === 'files')?.workspaces, ['human']);
  assert.deepEqual(manifests.find(app => app.id === 'notes')?.workspaces, ['human', 'agent']);
  await assert.rejects(call('workspace_launch', { app: 'files' }), /人のワークスペース専用/);
  assert.equal((await approved('ファイルを開く', [{ kind: 'layout', op: { type: 'launch', app: 'files' } }])).status, 'done');
  await page.frameLocator('iframe.linux-surface').locator('#status[data-shell]').waitFor();
  await page.locator('#a11y-files-status').filter({ hasText: /件|空です/ }).waitFor({ state: 'attached' });
  const linux = await tree('linux');
  assert.equal(linux.find(node => node.id === 'status')?.operation?.state, 'succeeded');
  assert.ok(linux.find(node => node.id === 'runtime')?.value);
  assert.ok(linux.find(node => node.id === 'diagnostics')?.value);

  const filename = '評価メモ.txt';
  const path = '/data/' + filename;
  const files = await tree('files');
  const setName = step('files', files.find(node => node.id === 'name'), 'setValue', filename);
  const create = step('files', files.find(node => node.id === 'create-file'), 'click');
  const created = await approved('ファイル名を入力して作成する', [setName, create]);
  assert.equal(created.status, 'done');
  assert.deepEqual(created.log.at(-1)?.outcome, { ok: true, code: 'created', path });

  const editor = await tree('editor');
  const body = editor.find(node => node.id === 'body');
  assert.equal(body?.value, '', 'editor is open when creation returns done');
  const content = '評価メモ\n端末と共有する文書';
  const saved = await approved('本文を入力して保存する', [
    step('editor', body, 'setValue', content),
    step('editor', editor.find(node => node.id === 'save'), 'click'),
  ]);
  assert.equal(saved.status, 'done');
  assert.equal(saved.log.at(-1)?.outcome?.code, 'saved');
  assert.equal(saved.log.at(-1)?.outcome?.path, path);
  assert.equal((await tree('editor')).find(node => node.id === 'status')?.operation?.code, 'saved');

  const duplicate = await approved('同名ファイルの作成を試す', [setName, create, { ...setName, data: '未実行' }]);
  assert.equal(duplicate.status, 'failed');
  assert.equal(duplicate.log.length, 2);
  assert.equal(duplicate.log.at(-1)?.outcome?.code, 'already_exists');
  assert.equal(duplicate.log.at(-1)?.outcome?.path, path);
  const after = await tree('files');
  assert.equal(after.find(node => node.id === 'name')?.value, filename);
  assert.equal(after.find(node => node.id === 'status')?.operation?.state, 'failed');
  assert.equal((await tree('editor')).find(node => node.id === 'body')?.value, content);
  console.log('MCP: app discovery, guest state, create, save, rejected duplicate and skipped subsequent action');
} finally {
  await browser.close();
  await client.close();
}
