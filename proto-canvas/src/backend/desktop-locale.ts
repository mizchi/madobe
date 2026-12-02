export type DesktopLocale = 'ja' | 'en';

let locale: DesktopLocale = 'ja';
export const text = (ja: string, en: string) => locale === 'en' ? en : ja;

const labels = {
  navigation: ['デスクトップの操作', 'Desktop navigation'],
  workspace: ['ワークスペース', 'Workspace'],
  personal: ['個人', 'Personal'],
  agent: ['Agent', 'Agent'],
  apps: ['アプリ', 'Apps'],
  windows: ['ウィンドウ', 'Windows'],
  activity: ['アクティビティ', 'Activity'],
  settings: ['設定', 'Settings'],
  center: ['コントロールセンター', 'Control center'],
  closeCenter: ['コントロールセンターを閉じる', 'Close control center'],
  developer: ['開発ツール', 'Developer tools'],
  appearance: ['外観と言語', 'Appearance and language'],
  theme: ['テーマ', 'Theme'],
  system: ['システムに従う', 'System'],
  light: ['ライト', 'Light'],
  dark: ['ダーク', 'Dark'],
  accent: ['アクセントカラー', 'Accent color'],
  blue: ['ブルー', 'Blue'],
  plum: ['プラム', 'Plum'],
  teal: ['ティール', 'Teal'],
  language: ['表示言語', 'Language'],
  input: ['入力', 'Text input'],
  linuxSettings: ['Linux の起動設定', 'Linux startup settings'],
  engine: ['実行環境', 'Runtime'],
  automatic: ['自動', 'Automatic'],
  hybrid: ['Odin / ハイブリッド CPU', 'Odin / Hybrid CPU'],
  independent: ['Odin / 独立 CPU', 'Odin / Independent CPU'],
  memory: ['メモリ', 'Memory'],
  display: ['画面', 'Display'],
  wayland: ['Wayland 端末', 'Wayland terminal'],
  framebuffer: ['フレームバッファ', 'Framebuffer'],
  network: ['ネットワーク', 'Network'],
  offline: ['外部接続なし', 'No external access'],
  fetch: ['登録先への HTTP', 'HTTP to configured hosts'],
  wisp: ['Wisp 中継', 'Wisp relay'],
  relay: ['中継 URL', 'Relay URLs'],
  disk: ['永続ディスク名', 'Persistent disk name'],
  optionalDisk: ['省略時は保存しない', 'Leave blank for temporary storage'],
  diskTools: ['永続ディスクの管理', 'Manage persistent disk'],
  export: ['書き出す', 'Export'],
  backup: ['バックアップ', 'Backup'],
  restore: ['復元', 'Restore'],
  reset: ['初期化', 'Reset'],
  sharedFiles: ['ファイルを /shared で共有', 'Share files at /shared'],
  audio: ['Linux の音声', 'Linux audio'],
  saveStartup: ['次回の起動設定を保存', 'Save startup settings'],
  arrange: ['自動整列', 'Arrange windows'],
  live: ['ライブプレビュー', 'Live preview'],
  package: ['アプリパッケージ', 'App packages'],
  packageUrl: ['パッケージ (app.json) の URL', 'Package (app.json) URL'],
  install: ['インストール', 'Install'],
  proposals: ['Agent の提案', 'Agent proposals'],
  autoApprove: ['sensitive でない提案は自動承認', 'Auto-approve non-sensitive proposals'],
  propose: ['Agent として提案する', 'Propose as agent'],
  actionExample: ['操作の例', 'Action example'],
  layoutExample: ['レイアウトの例', 'Layout example'],
  template: ['表示テンプレート', 'View templates'],
  templateId: ['対象のノード', 'Target node'],
  cardExample: ['カードの例', 'Card example'],
  invalidExample: ['不正な例', 'Invalid example'],
  apply: ['一時適用', 'Apply temporarily'],
  pin: ['固定', 'Pin'],
  reject: ['却下', 'Reject'],
  remove: ['削除', 'Remove'],
  diagnostics: ['ウィンドウ診断', 'Window diagnostics'],
  tree: ['意味ツリー', 'Semantic tree'],
  windowId: ['対象のウィンドウ', 'Target window'],
  audit: ['監査ログ', 'Audit log'],
} as const;

export function setDesktopLocale(next: string) {
  locale = next === 'en' ? 'en' : 'ja';
  document.documentElement.lang = locale;
  document.title = text('Madobe（窓辺）', 'Madobe');
  for (const [selector, attribute] of [
    ['data-text', null], ['data-label', 'aria-label'], ['data-placeholder', 'placeholder'],
  ] as const) {
    for (const element of document.querySelectorAll<HTMLElement>(`[${selector}]`)) {
      const label = labels[element.getAttribute(selector) as keyof typeof labels];
      if (!label) continue;
      const value = text(label[0], label[1]);
      if (attribute) element.setAttribute(attribute, value);
      else element.textContent = value;
    }
  }
}
