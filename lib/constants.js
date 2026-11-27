export const DB_NAME = 'tabman';
export const DB_VERSION = 1;
export const ARCHIVES_STORE = 'archives';

export const DEFAULT_SETTINGS = {
  idleDays: 2,
  ignoredUrls: [],
  aiEnabled: false,
  aiProvider: 'openai',
  apiKey: '',
  aiModel: '',
};

const INTERNAL_URL_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'chrome-search://',
  'edge://',
  'extension://',
  'about:',
  'devtools:',
  'devtools://',
  'view-source:',
];

export function isArchivableUrl(url) {
  if (!url) return false;
  return !INTERNAL_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function normalizePath(pathname) {
  if (!pathname || pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

function ruleMatchesUrl(parsedUrl, rawUrl, rawRule) {
  const rule = String(rawRule || '').trim();
  if (!rule) return false;

  if (rule.endsWith('*')) {
    const prefix = rule.slice(0, -1);
    return !!(prefix && rawUrl.startsWith(prefix));
  }

  const host = parsedUrl.hostname.toLowerCase();
  const path = normalizePath(parsedUrl.pathname);

  if (!rule.includes('://')) {
    if (!host) return false;
    const domainRule = rule.toLowerCase().replace(/^\*\./, '');
    return host === domainRule || host.endsWith(`.${domainRule}`);
  }

  try {
    const ruleUrl = new URL(rule);
    if (parsedUrl.protocol !== ruleUrl.protocol) return false;
    if (parsedUrl.protocol !== 'file:' && parsedUrl.origin !== ruleUrl.origin) {
      return false;
    }

    const rulePath = normalizePath(ruleUrl.pathname);
    if (rulePath === '/' && !ruleUrl.search) {
      return path === '/';
    }

    return path === rulePath && (!ruleUrl.search || parsedUrl.search === ruleUrl.search);
  } catch {
    return rawUrl === rule;
  }
}

export function getMatchingIgnoreRules(url, ignoredUrls = []) {
  if (!url || !Array.isArray(ignoredUrls) || ignoredUrls.length === 0) {
    return [];
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return [];
  }

  return ignoredUrls
    .map((r) => String(r || '').trim())
    .filter((rule) => rule && ruleMatchesUrl(parsedUrl, url, rule));
}

export function isUrlIgnored(url, ignoredUrls = []) {
  return getMatchingIgnoreRules(url, ignoredUrls).length > 0;
}

export function isTrackableUrl(url, ignoredUrls = []) {
  return isArchivableUrl(url) && !isUrlIgnored(url, ignoredUrls);
}

export function normalizeUrlWithoutHash(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url.split('#')[0];
  }
}

export function getDomain(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function uuid() {
  return crypto.randomUUID();
}

export function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatDateTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString();
}

export function formatRelativeTime(timestamp) {
  if (!timestamp) return 'unknown';
  const ms = Date.now() - Number(timestamp);
  if (ms < 0) return 'just now';

  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days === 1) return '1 day ago';
  return `${days} days ago`;
}

export function formatRelativeFuture(timestamp) {
  if (!timestamp) return 'unknown';
  const ms = Number(timestamp) - Date.now();
  if (ms <= 0) return 'any moment now';

  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `in ${seconds}s`;

  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `in ${minutes}m`;

  const hours = Math.ceil(minutes / 60);
  if (hours < 24) return `in ${hours}h`;

  const days = Math.ceil(hours / 24);
  if (days === 1) return 'in 1 day';
  return `in ${days} days`;
}

export function groupByWindowAndTabGroup(items) {
  const byWindow = new Map();

  for (const item of items) {
    const windowKey = item.windowId != null ? String(item.windowId) : 'unknown';
    if (!byWindow.has(windowKey)) {
      byWindow.set(windowKey, {
        windowId: item.windowId ?? null,
        groups: new Map(),
      });
    }

    const windowEntry = byWindow.get(windowKey);
    const groupKey =
      item.groupId != null && item.groupId !== -1 ? String(item.groupId) : 'ungrouped';

    if (!windowEntry.groups.has(groupKey)) {
      windowEntry.groups.set(groupKey, {
        groupId: groupKey === 'ungrouped' ? null : item.groupId,
        groupTitle: item.groupTitle || null,
        groupColor: item.groupColor || null,
        items: [],
      });
    }

    windowEntry.groups.get(groupKey).items.push(item);
  }

  const sortByArchived = (a, b) => new Date(b.archivedAt) - new Date(a.archivedAt);
  const windows = [...byWindow.values()];

  for (const windowEntry of windows) {
    for (const group of windowEntry.groups.values()) {
      group.items.sort(sortByArchived);
    }
    windowEntry.groups = [...windowEntry.groups.values()].sort((a, b) => {
      const aTime = a.items[0]?.archivedAt ?? 0;
      const bTime = b.items[0]?.archivedAt ?? 0;
      return new Date(bTime) - new Date(aTime);
    });
    windowEntry.latestArchivedAt = windowEntry.groups[0]?.items[0]?.archivedAt ?? 0;
  }

  windows.sort(
    (a, b) => new Date(b.latestArchivedAt) - new Date(a.latestArchivedAt)
  );

  return windows;
}

export function idleMs(idleDays) {
  return idleDays * 24 * 60 * 60 * 1000;
}
