import type { Notification } from './platform/types.ts';

export interface DesktopNotification extends Notification {
  source: string;
}

export interface NotificationGroup {
  app: string;
  source: string;
  count: number;
  latestAt: number;
  notifications: DesktopNotification[];
}

export interface NotificationCenterSnapshot {
  total: number;
  groups: NotificationGroup[];
}

/** The store appends in arrival order. Put the latest group and latest item first. */
export function groupNotifications(notifications: readonly DesktopNotification[]): NotificationGroup[] {
  const groups = new Map<string, DesktopNotification[]>();
  for (const n of notifications.toReversed()) {
    const items = groups.get(n.app);
    if (items) items.push(n);
    else groups.set(n.app, [n]);
  }
  return [...groups.values()].map(items => ({
    app: items[0].app, source: items[0].source, latestAt: items[0].at,
    count: items.length, notifications: items,
  }));
}
