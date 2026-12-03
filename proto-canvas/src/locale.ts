export type DesktopLocale = 'ja' | 'en';

let locale: DesktopLocale = 'ja';
export const desktopLocale = () => locale;
export const text = (ja: string, en: string) => locale === 'en' ? en : ja;
export function selectDesktopLocale(next: string) {
  locale = next === 'en' ? 'en' : 'ja';
}

const englishAppTitles: Record<string, string> = {
  linux: 'Linux Terminal', wayland: 'Wayland Terminal', files: 'Files', editor: 'Text Editor', launcher: 'Apps', 'agent-desk': 'Agent workspace',
};
export const appTitle = (id: string, title: string) => text(title, englishAppTitles[id] ?? title);
