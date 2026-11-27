import {
  isTrackableUrl,
  normalizeUrlWithoutHash,
  getDomain,
  uuid,
  idleMs,
  DEFAULT_SETTINGS,
} from '../lib/constants.js';
import { addArchive } from '../lib/db.js';
import { summarizeText } from '../lib/ai.js';
import { getTabGroupInfo } from '../lib/tab-context.js';
import { requestAutoSync } from '../lib/background-sync.js';

const ALARM_NAME = 'tabman-archive-check';
const ARCHIVE_CHECK_MINUTES = 15;
const STARTUP_RESTORE_GRACE_MS = 3000;
const SNIPPET_TIMEOUT_MS = 2500;

let lastActiveTabId = null;
let readyPromise = null;
let registryQueue = Promise.resolve();
let activeArchiveRun = null;
const closingByTabman = new Set();

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function withTabRegistry(fn) {
  const run = registryQueue.then(() => fn());
  registryQueue = run.catch(() => {});
  return run;
}

function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await setupAlarm();
      await reconcileTabs({ pruneMissing: false });
      try {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (active?.id) lastActiveTabId = active.id;
      } catch {
        // ignore
      }
    })().catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

ensureReady();

chrome.runtime.onInstalled.addListener(() => {
  installOrUpdateTasks();
});

chrome.runtime.onStartup.addListener(() => {
  startupTasks();
});

async function setupAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing || existing.periodInMinutes !== ARCHIVE_CHECK_MINUTES) {
    await chrome.alarms.create(ALARM_NAME, {
      periodInMinutes: ARCHIVE_CHECK_MINUTES,
      delayInMinutes: ARCHIVE_CHECK_MINUTES,
    });
  }
}

async function getArchiveSchedule() {
  await ensureReady();
  const settings = await getSettings();
  await setupAlarm();
  const scheduled = (await chrome.alarms.get(ALARM_NAME))?.scheduledTime ?? null;
  return {
    nextCheckAt: scheduled,
    intervalMinutes: ARCHIVE_CHECK_MINUTES,
    idleDays: settings.idleDays,
  };
}

async function installOrUpdateTasks() {
  await ensureReady();
  await reconcileTabs({ pruneMissing: true });
  try {
    await archiveIdleTabs();
  } catch (err) {
    console.error('Tabman install archive check failed:', err);
  }
}

async function startupTasks() {
  await ensureReady();
  // Wait briefly for browser session restore tabs to finish registering
  await new Promise((resolve) => setTimeout(resolve, STARTUP_RESTORE_GRACE_MS));
  await reconcileTabs({ pruneMissing: true });
  try {
    await archiveIdleTabs();
  } catch (err) {
    console.error('Tabman startup archive check failed:', err);
  }
  try {
    await requestAutoSync();
  } catch {
    // Sync folder may not be configured
  }
}

async function getSettings() {
  const stored = await chrome.storage.local.get(['settings']);
  return { ...DEFAULT_SETTINGS, ...stored.settings };
}

async function getTabRegistry() {
  const stored = await chrome.storage.local.get(['tabRegistry']);
  return stored.tabRegistry || {};
}

async function saveTabRegistry(registry) {
  await chrome.storage.local.set({ tabRegistry: registry });
}

function getTabIdleMs(entry, now = Date.now()) {
  const baseline = entry.lastAccessedAt ?? entry.openedAt ?? now;
  return Math.max(0, now - baseline);
}

function createEntryFromTab(tab, url, now = Date.now(), { useBrowserLastAccessed = false } = {}) {
  const browserLastAccessed =
    useBrowserLastAccessed &&
    typeof tab.lastAccessed === 'number' &&
    Number.isFinite(tab.lastAccessed) &&
    tab.lastAccessed > 0 &&
    tab.lastAccessed <= now
      ? tab.lastAccessed
      : now;

  return {
    tabId: tab.id,
    url,
    title: tab.title || '',
    domain: getDomain(url),
    windowId: tab.windowId ?? null,
    groupId: tab.groupId ?? -1,
    openedAt: browserLastAccessed,
    lastAccessedAt: browserLastAccessed,
    snippet: '',
    status: 'open',
  };
}

async function reconcileTabs({ pruneMissing = true } = {}) {
  const tabsNeedingSnippet = [];
  let summary = { trackedCount: 0, windowCount: 0, newlyAddedCount: 0 };

  await withTabRegistry(async () => {
    const settings = await getSettings();
    const registry = await getTabRegistry();
    const tabs = await chrome.tabs.query({});
    const now = Date.now();

    const nextRegistry = {};
    const matchedOldKeys = new Set();
    const matchedOpenTabIds = new Set();
    const windowIds = new Set();
    let newlyAddedCount = 0;

    // Pass 1: match tabs whose tabId still exists in registry
    for (const tab of tabs) {
      if (!tab.id) continue;
      const url = tab.url || tab.pendingUrl || '';
      if (!isTrackableUrl(url, settings.ignoredUrls)) continue;

      const existing = registry[tab.id];
      if (!existing || existing.status === 'archiving') continue;

      const urlChanged =
        normalizeUrlWithoutHash(existing.url) !== normalizeUrlWithoutHash(url);

      nextRegistry[tab.id] = urlChanged
        ? createEntryFromTab(tab, url, now)
        : {
            ...existing,
            tabId: tab.id,
            url,
            title: tab.title || existing.title,
            domain: getDomain(url),
            windowId: tab.windowId ?? existing.windowId ?? null,
            groupId: tab.groupId ?? existing.groupId ?? -1,
            lastAccessedAt: existing.lastAccessedAt ?? existing.openedAt ?? now,
            status: 'open',
          };

      matchedOldKeys.add(String(tab.id));
      matchedOpenTabIds.add(tab.id);
      if (tab.windowId != null) windowIds.add(tab.windowId);

      if (!nextRegistry[tab.id].snippet && tab.status === 'complete' && !tab.discarded) {
        tabsNeedingSnippet.push(tab.id);
      }
    }

    // Pass 2: rebind entries across browser restarts (new tabIds assigned on restore)
    const unmatchedOpenTabs = tabs.filter((t) => {
      if (!t.id || matchedOpenTabIds.has(t.id)) return false;
      const url = t.url || t.pendingUrl || '';
      return isTrackableUrl(url, settings.ignoredUrls);
    });

    for (const [oldKey, entry] of Object.entries(registry)) {
      if (matchedOldKeys.has(oldKey) || !entry || entry.status === 'archiving') continue;

      const entryNorm = normalizeUrlWithoutHash(entry.url);
      let matchIdx = unmatchedOpenTabs.findIndex((t) => {
        const tUrl = t.url || t.pendingUrl || '';
        return (
          normalizeUrlWithoutHash(tUrl) === entryNorm &&
          t.windowId === entry.windowId
        );
      });
      if (matchIdx === -1) {
        matchIdx = unmatchedOpenTabs.findIndex((t) => {
          const tUrl = t.url || t.pendingUrl || '';
          return normalizeUrlWithoutHash(tUrl) === entryNorm;
        });
      }

      if (matchIdx !== -1) {
        const [matchedTab] = unmatchedOpenTabs.splice(matchIdx, 1);
        const url = matchedTab.url || matchedTab.pendingUrl || entry.url;
        nextRegistry[matchedTab.id] = {
          ...entry,
          tabId: matchedTab.id,
          url,
          title: matchedTab.title || entry.title,
          domain: getDomain(url),
          windowId: matchedTab.windowId ?? entry.windowId ?? null,
          groupId: matchedTab.groupId ?? entry.groupId ?? -1,
          lastAccessedAt: entry.lastAccessedAt ?? entry.openedAt ?? now,
          status: 'open',
        };
        matchedOldKeys.add(oldKey);
        matchedOpenTabIds.add(matchedTab.id);
        if (matchedTab.windowId != null) windowIds.add(matchedTab.windowId);

        if (
          !nextRegistry[matchedTab.id].snippet &&
          matchedTab.status === 'complete' &&
          !matchedTab.discarded
        ) {
          tabsNeedingSnippet.push(matchedTab.id);
        }
      } else if (!pruneMissing) {
        nextRegistry[oldKey] = entry;
      }
    }

    // Pass 3: capture any remaining open trackable tabs not yet in registry
    for (const tab of unmatchedOpenTabs) {
      const url = tab.url || tab.pendingUrl || '';
      if (!tab.id || !isTrackableUrl(url, settings.ignoredUrls)) continue;
      nextRegistry[tab.id] = createEntryFromTab(tab, url, now, {
        useBrowserLastAccessed: true,
      });
      newlyAddedCount += 1;
      if (tab.windowId != null) windowIds.add(tab.windowId);
      if (tab.status === 'complete' && !tab.discarded) {
        tabsNeedingSnippet.push(tab.id);
      }
    }

    await saveTabRegistry(nextRegistry);
    summary = {
      trackedCount: Object.keys(nextRegistry).length,
      windowCount: windowIds.size,
      newlyAddedCount,
    };
  });

  // Never block tab reconciliation or UI preview on slow/sleeping tab renderers
  if (tabsNeedingSnippet.length > 0) {
    captureSnippetsBatch(tabsNeedingSnippet).catch(() => {});
  }

  return summary;
}

async function captureSnippetsBatch(tabIds, concurrency = 4) {
  for (let i = 0; i < tabIds.length; i += concurrency) {
    const chunk = tabIds.slice(i, i + concurrency);
    await Promise.allSettled(chunk.map((id) => captureSnippet(id)));
  }
}

async function captureSnippet(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.discarded || tab.status !== 'complete') return;

    const settings = await getSettings();
    const url = tab.url || '';
    if (!isTrackableUrl(url, settings.ignoredUrls)) return;

    let results = null;
    try {
      results = await withTimeout(
        chrome.tabs.sendMessage(tabId, { action: 'extractSnippet' }),
        SNIPPET_TIMEOUT_MS
      );
    } catch {
      // Content script may not be injected yet on tabs open before install/reload
      try {
        await withTimeout(
          chrome.scripting.executeScript({
            target: { tabId },
            files: ['content/extract-snippet.js'],
          }),
          SNIPPET_TIMEOUT_MS
        );
        results = await withTimeout(
          chrome.tabs.sendMessage(tabId, { action: 'extractSnippet' }),
          SNIPPET_TIMEOUT_MS
        );
      } catch {
        return;
      }
    }

    const snippet = results?.snippet?.trim();
    if (!snippet) return;

    await withTabRegistry(async () => {
      const registry = await getTabRegistry();
      const entry = registry[tabId];
      if (!entry) return;
      if (normalizeUrlWithoutHash(entry.url) !== normalizeUrlWithoutHash(url)) return;
      entry.snippet = snippet;
      await saveTabRegistry(registry);
    });
  } catch {
    // Restricted, sleeping, or closed tab
  }
}

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await ensureReady();

  if (lastActiveTabId && lastActiveTabId !== activeInfo.tabId) {
    await captureSnippet(lastActiveTabId);
  }

  let tab = null;
  try {
    tab = await chrome.tabs.get(activeInfo.tabId);
  } catch {
    lastActiveTabId = null;
    return;
  }

  const settings = await getSettings();
  const url = tab.url || tab.pendingUrl || '';
  let shouldCapture = false;

  if (isTrackableUrl(url, settings.ignoredUrls)) {
    const now = Date.now();
    await withTabRegistry(async () => {
      const registry = await getTabRegistry();
      const existing = registry[activeInfo.tabId];

      if (existing) {
        const urlChanged =
          normalizeUrlWithoutHash(existing.url) !== normalizeUrlWithoutHash(url);
        if (urlChanged) {
          registry[activeInfo.tabId] = createEntryFromTab(tab, url, now);
        } else {
          existing.lastAccessedAt = now;
          existing.url = url;
          existing.title = tab.title || existing.title;
          existing.domain = getDomain(url);
          existing.windowId = tab.windowId ?? existing.windowId;
          existing.groupId = tab.groupId ?? existing.groupId;
        }
      } else {
        registry[activeInfo.tabId] = createEntryFromTab(tab, url, now);
      }

      shouldCapture = !registry[activeInfo.tabId].snippet && tab.status === 'complete';
      await saveTabRegistry(registry);
    });
  }

  lastActiveTabId = activeInfo.tabId;

  if (shouldCapture) {
    await captureSnippet(activeInfo.tabId);
  }
});

chrome.tabs.onCreated.addListener(async (tab) => {
  await ensureReady();
  const url = tab.url || tab.pendingUrl || '';
  const settings = await getSettings();
  if (!tab.id || !isTrackableUrl(url, settings.ignoredUrls)) return;

  await withTabRegistry(async () => {
    const registry = await getTabRegistry();
    if (!registry[tab.id]) {
      registry[tab.id] = createEntryFromTab(tab, url, Date.now());
      await saveTabRegistry(registry);
    }
  });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureReady();
  const url = tab.url || tab.pendingUrl || '';
  const settings = await getSettings();

  await withTabRegistry(async () => {
    const registry = await getTabRegistry();

    if (!isTrackableUrl(url, settings.ignoredUrls)) {
      if (registry[tabId]) {
        delete registry[tabId];
        await saveTabRegistry(registry);
      }
      return;
    }

    const now = Date.now();
    const existing = registry[tabId];

    if (!existing) {
      registry[tabId] = createEntryFromTab(tab, url, now);
      await saveTabRegistry(registry);
      return;
    }

    const urlChanged =
      normalizeUrlWithoutHash(existing.url) !== normalizeUrlWithoutHash(url);

    if (urlChanged) {
      registry[tabId] = createEntryFromTab(tab, url, now);
    } else {
      existing.url = url;
      existing.domain = getDomain(url);
      if (changeInfo.title || tab.title) {
        existing.title = tab.title || existing.title;
      }
      existing.windowId = tab.windowId ?? existing.windowId;
      existing.groupId = tab.groupId ?? existing.groupId;
    }

    await saveTabRegistry(registry);
  });

  if (changeInfo.status === 'complete' && isTrackableUrl(url, settings.ignoredUrls)) {
    await captureSnippet(tabId);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureReady();

  await withTabRegistry(async () => {
    closingByTabman.delete(tabId);
    const registry = await getTabRegistry();
    if (registry[tabId]) {
      delete registry[tabId];
      await saveTabRegistry(registry);
    }
  });

  if (lastActiveTabId === tabId) {
    lastActiveTabId = null;
  }
});

chrome.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
  await ensureReady();

  await withTabRegistry(async () => {
    const registry = await getTabRegistry();
    if (registry[removedTabId]) {
      registry[addedTabId] = {
        ...registry[removedTabId],
        tabId: addedTabId,
      };
      delete registry[removedTabId];
      await saveTabRegistry(registry);
    }
  });

  if (lastActiveTabId === removedTabId) {
    lastActiveTabId = addedTabId;
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    archiveIdleTabs();
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.settings) {
    ensureReady()
      .then(() => reconcileTabs({ pruneMissing: true }))
      .catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const replyAsync = (promiseFn, errorShape = (err) => ({ success: false, error: err.message })) => {
    let settled = false;
    const safeRespond = (payload) => {
      if (settled) return;
      settled = true;
      try {
        sendResponse(payload);
      } catch {
        // Channel already closed
      }
    };

    try {
      Promise.resolve(promiseFn())
        .then((res) => safeRespond(res))
        .catch((err) => safeRespond(errorShape(err)));
    } catch (err) {
      safeRespond(errorShape(err));
    }
    return true;
  };

  if (message?.action === 'archiveNow') {
    return replyAsync(async () => ({
      success: true,
      ...(await archiveIdleTabs({ force: message.force })),
    }));
  }

  if (message?.action === 'getTrackedTabs') {
    return replyAsync(
      async () => ({ tabs: await getTrackedTabsPreview() }),
      (err) => ({ tabs: [], error: err.message })
    );
  }

  if (message?.action === 'reconcileTabs') {
    return replyAsync(async () => ({
      success: true,
      ...(await reconcileTabs({ pruneMissing: true })),
    }));
  }

  if (message?.action === 'resetTracking') {
    return replyAsync(async () => {
      await withTabRegistry(async () => {
        await saveTabRegistry({});
        lastActiveTabId = null;
      });
      await reconcileTabs({ pruneMissing: true });
      return { success: true };
    });
  }

  if (message?.action === 'getArchiveSchedule') {
    return replyAsync(
      () => getArchiveSchedule(),
      (err) => ({ error: err.message })
    );
  }

  if (message?.action === 'syncToFile') {
    sendResponse({ success: true, note: 'Sync handled by archive page' });
    return false;
  }
});

async function getTrackedTabsPreview() {
  await ensureReady();
  await reconcileTabs({ pruneMissing: true });

  const settings = await getSettings();
  const registry = await getTabRegistry();
  const threshold = idleMs(settings.idleDays);
  const now = Date.now();
  const tabs = [];

  const [openTabs, allGroups] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabGroups.query({}).catch(() => []),
  ]);
  const groupMap = new Map(allGroups.map((g) => [g.id, g]));

  for (const tab of openTabs) {
    const url = tab.url || tab.pendingUrl || '';
    if (!tab.id || !isTrackableUrl(url, settings.ignoredUrls)) continue;

    const entry = registry[tab.id];
    const idle = entry ? getTabIdleMs(entry, now) : 0;
    const group =
      tab.groupId != null && tab.groupId !== -1 ? groupMap.get(tab.groupId) : null;

    tabs.push({
      tabId: tab.id,
      title: tab.title || entry?.title || 'Untitled',
      url: url || entry?.url,
      windowId: tab.windowId ?? null,
      groupId: group?.id ?? (tab.groupId != null && tab.groupId !== -1 ? tab.groupId : null),
      groupTitle: group?.title || null,
      groupColor: group?.color || null,
      lastAccessedAt: entry?.lastAccessedAt ?? null,
      trackedSince: entry?.openedAt ?? null,
      snippetCaptured: !!entry?.snippet,
      pinned: !!tab.pinned,
      tracked: !!entry,
      idleDays: (idle / (24 * 60 * 60 * 1000)).toFixed(2),
      eligible: !!entry && !tab.pinned && idle >= threshold,
    });
  }

  return tabs.sort((a, b) => {
    const winA = a.windowId ?? 0;
    const winB = b.windowId ?? 0;
    if (winA !== winB) return winA - winB;

    const grpA = a.groupId ?? -1;
    const grpB = b.groupId ?? -1;
    if (grpA !== grpB) return grpA - grpB;

    const aSort = a.lastAccessedAt ?? a.trackedSince ?? Number.MAX_SAFE_INTEGER;
    const bSort = b.lastAccessedAt ?? b.trackedSince ?? Number.MAX_SAFE_INTEGER;
    return aSort - bSort;
  });
}

async function archiveIdleTabs({ force = false } = {}) {
  if (activeArchiveRun) return activeArchiveRun;

  activeArchiveRun = (async () => {
    await ensureReady();
    await reconcileTabs({ pruneMissing: true });

    const settings = await getSettings();
    const registrySnapshot = await getTabRegistry();
    const threshold = force ? 0 : idleMs(settings.idleDays);
    const now = Date.now();
    const lastFocusedWindow = await chrome.windows.getLastFocused().catch(() => null);

    const results = { archived: [], skipped: [], errors: [] };

    for (const [tabIdStr, entry] of Object.entries(registrySnapshot)) {
      const tabId = Number(tabIdStr);

      try {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !isTrackableUrl(tab.url, settings.ignoredUrls)) {
          results.skipped.push({ tabId, title: entry.title, reason: 'tab gone or ignored' });
          await withTabRegistry(async () => {
            const reg = await getTabRegistry();
            delete reg[tabId];
            await saveTabRegistry(reg);
          });
          continue;
        }

        if (!force && tab.pinned) {
          results.skipped.push({ tabId, title: entry.title, reason: 'pinned tab' });
          continue;
        }

        if (
          !force &&
          tab.active &&
          lastFocusedWindow?.focused &&
          tab.windowId === lastFocusedWindow.id
        ) {
          results.skipped.push({ tabId, title: entry.title, reason: 'currently active tab' });
          continue;
        }

        const idle = getTabIdleMs(entry, now);
        if (idle < threshold) {
          results.skipped.push({ tabId, title: entry.title, reason: 'not idle enough' });
          continue;
        }

        let snippet = entry.snippet || '';
        if (!snippet && !tab.discarded) {
          await captureSnippet(tabId);
          const updated = await getTabRegistry();
          snippet = updated[tabId]?.snippet || '';
        }

        let summary = null;
        let summarySource = 'snippet';

        if (settings.aiEnabled && settings.apiKey?.trim()) {
          try {
            const textForAi = snippet || tab.title || tab.url;
            summary = await summarizeText(
              settings.aiProvider,
              settings.apiKey,
              settings.aiModel,
              textForAi
            );
            if (summary) summarySource = settings.aiProvider;
          } catch (err) {
            results.errors.push({ tabId, title: entry.title, error: `AI: ${err.message}` });
          }
        }

        const groupInfo = await getTabGroupInfo(tab);

        const record = {
          id: uuid(),
          title: tab.title || entry.title || 'Untitled',
          url: tab.url || entry.url,
          domain: getDomain(tab.url || entry.url),
          windowId: tab.windowId ?? null,
          groupId: groupInfo?.groupId ?? null,
          groupTitle: groupInfo?.title ?? null,
          groupColor: groupInfo?.color ?? null,
          openedAt: new Date(entry.openedAt ?? now).toISOString(),
          archivedAt: new Date().toISOString(),
          lastAccessedAt: new Date(entry.lastAccessedAt ?? entry.openedAt ?? now).toISOString(),
          snippet,
          summary,
          summarySource,
        };

        await addArchive(record);

        closingByTabman.add(tabId);
        await withTabRegistry(async () => {
          const reg = await getTabRegistry();
          delete reg[tabId];
          await saveTabRegistry(reg);
        });

        try {
          await chrome.tabs.remove(tabId);
        } catch {
          closingByTabman.delete(tabId);
        }

        results.archived.push({ tabId, title: record.title, id: record.id });
      } catch (err) {
        closingByTabman.delete(tabId);
        results.errors.push({ tabId, title: entry.title, error: err.message });
      }
    }

    if (results.archived.length > 0) {
      chrome.runtime.sendMessage({ action: 'archivesUpdated' }).catch(() => {});
      requestAutoSync().catch(() => {});
    }

    return results;
  })();

  try {
    return await activeArchiveRun;
  } finally {
    activeArchiveRun = null;
  }
}
