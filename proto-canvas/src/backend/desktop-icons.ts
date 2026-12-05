const icons = {
  brand: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 3v18"/>',
  personal: '<circle cx="12" cy="8" r="3.25"/><path d="M5 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1"/>',
  agent: '<rect x="4" y="7" width="16" height="13" rx="4"/><path d="M12 7V4m-3 9v1m6-1v1M2 12v3m20-3v3"/>',
  apps: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  windows: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M5 16H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h10a1 1 0 0 1 1 1v1M8 12h13"/>',
  activity: '<path d="M3 12h4l2.5-6 4.5 12 2.5-6H21"/>',
  notifications: '<path d="M18 9a6 6 0 0 0-12 0c0 6-2 6-2 8h16c0-2-2-2-2-8m-8 11a2 2 0 0 0 4 0"/>',
  settings: '<path d="M3 6h4m4 0h10M3 12h10m4 0h4M3 18h2m4 0h12"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="7" cy="18" r="2"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  developer: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4m-4 4v2"/>',
  unlock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.8-1M12 15v2"/>',
} as const;

const appIcons = {
  todo: '<path d="m3 6 2 2 4-4m-6 9 2 2 4-4m3-4h9m-9 7h9"/><rect x="4" y="18" width="3" height="3" rx=".5"/><path d="M12 19.5h9"/>',
  settings: icons.settings,
  notes: '<rect x="5" y="3" width="15" height="18" rx="2"/><path d="M3 7h4M3 12h4m-4 5h4m4-9h5m-5 4h5m-5 4h3"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 5h2m4 0h2m-8 3h2"/>',
  chat: '<path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9l-5 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/><path d="M8 9h8m-8 4h5"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  linux: '<path d="M8 9V7a4 4 0 0 1 8 0v2l3 6-1 2h-1l1 3-4 1-2-1-2 1-4-1 1-3H6l-1-2 3-6Z"/><path d="M9.5 7.5h.1m4.8 0h.1M10 10l2 1 2-1m-4.5 9a4 4 0 0 1-1-2.5c0-2.2 1.6-4 3.5-4s3.5 1.8 3.5 4a4 4 0 0 1-1 2.5"/>',
  wayland: '<rect x="7" y="8" width="14" height="13" rx="2"/><path d="M4 16H3V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2m-6 7 2 2-2 2m4 1h3"/>',
  files: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 4h18"/>',
  editor: '<path d="M12 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3M8 8h2m-2 9h2m3-4 1-3 5-5 2 2-5 5-3 1Z"/>',
} as const;

const packageIcon = '<path d="m12 3 9 4.5v9L12 21l-9-4.5v-9L12 3Zm0 9 9-4.5M12 12 3 7.5m9 4.5v9m-4.5-15.75 9 4.5"/>';

export function desktopIcon(name: keyof typeof icons): string {
  return iconSvg(icons[name]);
}

export function desktopAppIcon(app: string): string {
  return iconSvg(Object.hasOwn(appIcons, app) ? appIcons[app as keyof typeof appIcons] : packageIcon);
}

function iconSvg(drawing: string): string {
  return `<svg class="desktop-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${drawing}</svg>`;
}
