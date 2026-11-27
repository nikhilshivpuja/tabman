import { getAllArchives, deleteArchives, mergeArchives } from '../lib/db.js';
import { groupByWindowAndTabGroup, formatDateTime, formatRelativeFuture } from '../lib/constants.js';
import { TAB_GROUP_COLORS } from '../lib/tab-context.js';
import { recordArchiveDeletions } from '../lib/sync.js';
import {
  exportArchivesToFile,
  importArchivesFromFile,
  autoSyncArchives,
  getSyncDirectoryHandle,
  pickSyncDirectory,
} from '../lib/storage.js';

const searchInput = document.getElementById('search');
const domainFilter = document.getElementById('domain-filter');
const archiveList = document.getElementById('archive-list');
const emptyState = document.getElementById('empty-state');
const statsEl = document.getElementById('stats');
const scheduleEl = document.getElementById('schedule-info');
const syncBanner = document.getElementById('sync-banner');
const syncBannerText = document.getElementById('sync-banner-text');

const bulkBar = document.getElementById('bulk-bar');
const selectAllCheckbox = document.getElementById('select-all');
const selectedCountEl = document.getElementById('selected-count');
const bulkOpenRemoveBtn = document.getElementById('bulk-open-remove');
const bulkDeleteBtn = document.getElementById('bulk-delete');
const clearSelectionBtn = document.getElementById('clear-selection');

const floatingBulkBar = document.getElementById('floating-bulk-bar');
const floatingSelectedCountEl = document.getElementById('floating-selected-count');
const floatingSelectAllBtn = document.getElementById('floating-select-all');
const floatingOpenRemoveBtn = document.getElementById('floating-open-remove');
const floatingDeleteBtn = document.getElementById('floating-delete');
const floatingClearBtn = document.getElementById('floating-clear');

const tabButtons = document.querySelectorAll('.tab-btn');
const panels = {
  archive: document.getElementById('panel-archive'),
  settings: document.getElementById('panel-settings'),
};

let allArchives = [];
let visibleItemsOrder = [];
const selectedIds = new Set();
let lastClickedId = null;
let scheduleTimer = null;
let cachedSyncHandle = null;

function resolveTabFromHash() {
  return window.location.hash === '#settings' ? 'settings' : 'archive';
}

function setActiveTab(tabName, { updateHash = true } = {}) {
  const target = tabName === 'settings' ? 'settings' : 'archive';

  for (const btn of tabButtons) {
    const active = btn.dataset.tab === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }

  for (const [name, panel] of Object.entries(panels)) {
    panel.hidden = name !== target;
  }

  if (updateHash && window.location.hash !== `#${target}`) {
    history.replaceState(null, '', `#${target}`);
  }

  window.dispatchEvent(new CustomEvent('tabman:tabchange', { detail: { tab: target } }));
}

function bindTabNavigation() {
  for (const btn of tabButtons) {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  }

  window.addEventListener('hashchange', () => {
    setActiveTab(resolveTabFromHash(), { updateHash: false });
  });

  setActiveTab(resolveTabFromHash(), { updateHash: false });
}

function safeExternalUrl(url) {
  try {
    const parsed = new URL(url);
    if (['http:', 'https:', 'file:', 'ftp:'].includes(parsed.protocol)) {
      return parsed.toString();
    }
  } catch {
    // ignore invalid URLs
  }
  return '#';
}

async function refreshArchives({ sync = false, interactive = false } = {}) {
  if (sync) {
    cachedSyncHandle = await getSyncDirectoryHandle().catch(() => null);
    try {
      const result = await autoSyncArchives({ interactive });
      if (syncBanner) {
        syncBanner.hidden = result?.reason !== 'no-permission';
        if (result?.reason === 'no-permission' && syncBannerText) {
          const folderLabel = cachedSyncHandle?.name ? ` (${cachedSyncHandle.name})` : '';
          syncBannerText.textContent = `Cross-device sync folder${folderLabel} needs permission after browser restart.`;
        }
      }
    } catch (err) {
      if (syncBanner) {
        syncBanner.hidden = false;
        if (syncBannerText) {
          syncBannerText.textContent = `Sync error: ${err.message}. Click "Choose folder" to re-link.`;
        }
      }
    }
  }
  allArchives = await getAllArchives();
  populateDomainFilter();
  render();
}

async function init() {
  bindTabNavigation();
  bindEvents();
  cachedSyncHandle = await getSyncDirectoryHandle().catch(() => null);
  await refreshArchives({ sync: true, interactive: false });
  await updateScheduleInfo();
  scheduleTimer = setInterval(updateScheduleInfo, 60_000);
}

async function updateScheduleInfo() {
  try {
    const schedule = await chrome.runtime.sendMessage({ action: 'getArchiveSchedule' });
    if (schedule?.error || schedule?.nextCheckAt == null) {
      scheduleEl.textContent = 'Next automatic archive check: not scheduled yet.';
      scheduleEl.hidden = false;
      return;
    }

    const relative = formatRelativeFuture(schedule.nextCheckAt);
    const absolute = formatDateTime(schedule.nextCheckAt);
    const idleLabel = schedule.idleDays === 1 ? '1 day' : `${schedule.idleDays} days`;

    scheduleEl.innerHTML =
      `Next automatic archive check: <strong>${relative}</strong> (${absolute}). ` +
      `Repeats every ${schedule.intervalMinutes} minutes. ` +
      `Also runs on browser startup and when settings are saved. ` +
      `Idle threshold: ${idleLabel}. Archives auto-sync to your linked folder when configured.`;
    scheduleEl.hidden = false;
  } catch {
    scheduleEl.textContent = 'Could not load archive schedule.';
    scheduleEl.hidden = false;
  }
}

async function removeArchiveEntries(ids) {
  const idSet = new Set(ids.map((id) => String(id)));
  const items = allArchives.filter((a) => idSet.has(String(a.id)));
  const dbIds = items.length > 0 ? items.map((a) => a.id) : [...ids];

  await recordArchiveDeletions(items);
  await deleteArchives(dbIds);

  for (const id of idSet) {
    selectedIds.delete(id);
  }
  lastClickedId = null;

  await refreshArchives({ sync: true, interactive: false });
}

function populateDomainFilter() {
  const previous = domainFilter.value;
  const domains = [...new Set(allArchives.map((a) => a.domain).filter(Boolean))].sort();
  domainFilter.innerHTML = '<option value="">All domains</option>';
  for (const domain of domains) {
    const opt = document.createElement('option');
    opt.value = domain;
    opt.textContent = domain;
    domainFilter.appendChild(opt);
  }
  if (previous && domains.includes(previous)) {
    domainFilter.value = previous;
  }
}

function getFilteredArchives() {
  const query = searchInput.value.trim().toLowerCase();
  const domain = domainFilter.value;

  return allArchives.filter((a) => {
    if (domain && a.domain !== domain) return false;
    if (!query) return true;
    const haystack = [
      a.title,
      a.url,
      a.snippet,
      a.summary,
      a.domain,
      a.groupTitle,
      a.windowId != null ? String(a.windowId) : '',
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  });
}

function updateSelectionUi() {
  const visibleSet = new Set(visibleItemsOrder.map((id) => String(id)));
  for (const id of [...selectedIds]) {
    if (!visibleSet.has(id)) selectedIds.delete(id);
  }

  const totalVisible = visibleItemsOrder.length;
  const selectedCount = selectedIds.size;

  selectAllCheckbox.checked = totalVisible > 0 && selectedCount === totalVisible;
  selectAllCheckbox.indeterminate = selectedCount > 0 && selectedCount < totalVisible;

  selectedCountEl.textContent = `${selectedCount} selected`;
  bulkOpenRemoveBtn.disabled = selectedCount === 0;
  bulkDeleteBtn.disabled = selectedCount === 0;
  clearSelectionBtn.hidden = selectedCount === 0;

  if (floatingBulkBar) {
    floatingBulkBar.hidden = selectedCount === 0;
    floatingSelectedCountEl.textContent = `${selectedCount} of ${totalVisible} selected`;
    floatingSelectAllBtn.textContent =
      totalVisible > 0 && selectedCount === totalVisible ? 'Deselect all' : 'Select all';
  }

  archiveList.querySelectorAll('.archive-item').forEach((card) => {
    const id = card.dataset.id;
    const isSelected = selectedIds.has(id);
    card.classList.toggle('selected', isSelected);
    const cb = card.querySelector('.item-select');
    if (cb) cb.checked = isSelected;
  });

  archiveList.querySelectorAll('.window-group').forEach((section) => {
    const itemBoxes = [...section.querySelectorAll('.item-select')];
    const windowCb = section.querySelector('.window-select');
    if (!windowCb) return;
    const checkedCount = itemBoxes.filter((cb) => selectedIds.has(cb.dataset.id)).length;
    windowCb.checked = itemBoxes.length > 0 && checkedCount === itemBoxes.length;
    windowCb.indeterminate = checkedCount > 0 && checkedCount < itemBoxes.length;
  });
}

function render() {
  const filtered = getFilteredArchives();
  statsEl.textContent = `${filtered.length} of ${allArchives.length} archived tabs`;
  archiveList.innerHTML = '';
  visibleItemsOrder = [];

  bulkBar.hidden = filtered.length === 0;

  if (filtered.length === 0) {
    emptyState.hidden = allArchives.length > 0;
    selectedIds.clear();
    lastClickedId = null;
    updateSelectionUi();
    return;
  }

  emptyState.hidden = true;
  const windows = groupByWindowAndTabGroup(filtered);

  for (const windowEntry of windows) {
    const windowSection = document.createElement('section');
    windowSection.className = 'window-group';

    const windowItemsCount = windowEntry.groups.reduce(
      (sum, g) => sum + g.items.length,
      0
    );
    const countLabel = windowItemsCount === 1 ? '1 tab' : `${windowItemsCount} tabs`;

    const heading = document.createElement('div');
    heading.className = 'window-heading';
    heading.innerHTML = `
      <label class="checkbox-label">
        <input type="checkbox" class="window-select">
        <span>${escapeHtml(formatWindowLabel(windowEntry.windowId))}</span>
      </label>
      <span class="muted">${countLabel}</span>
    `;

    const windowCheckbox = heading.querySelector('.window-select');
    windowCheckbox.addEventListener('change', () => {
      const idsInWindow = [...windowSection.querySelectorAll('.item-select')].map(
        (cb) => cb.dataset.id
      );
      for (const id of idsInWindow) {
        if (windowCheckbox.checked) selectedIds.add(id);
        else selectedIds.delete(id);
      }
      lastClickedId = null;
      updateSelectionUi();
    });

    windowSection.appendChild(heading);

    for (const group of windowEntry.groups) {
      const groupSection = document.createElement('div');
      groupSection.className = 'tab-group-section';
      groupSection.innerHTML = formatGroupHeading(group);

      for (const item of group.items) {
        visibleItemsOrder.push(String(item.id));
        groupSection.appendChild(renderItem(item));
      }
      windowSection.appendChild(groupSection);
    }

    archiveList.appendChild(windowSection);
  }

  updateSelectionUi();
}

function formatWindowLabel(windowId) {
  if (windowId == null) return 'Unknown window';
  return `Window ${windowId}`;
}

function formatGroupHeading(group) {
  if (group.groupId == null) {
    return '<h3 class="group-heading ungrouped">Ungrouped</h3>';
  }

  const title = group.groupTitle?.trim() || `Group ${group.groupId}`;
  const color = TAB_GROUP_COLORS[group.groupColor] || TAB_GROUP_COLORS.grey;
  return `<h3 class="group-heading"><span class="group-dot" style="background:${color}"></span>${escapeHtml(title)}</h3>`;
}

function renderItem(item) {
  const itemId = String(item.id);
  const card = document.createElement('article');
  card.className = 'card archive-item';
  card.dataset.id = itemId;

  const safeHref = safeExternalUrl(item.url);
  const preview = item.summary || item.snippet || '';
  const badge =
    item.summarySource && item.summarySource !== 'snippet'
      ? `<span class="badge">${escapeHtml(item.summarySource)}</span>`
      : '';

  card.innerHTML = `
    <div class="archive-item-header">
      <input type="checkbox" class="item-select" data-id="${escapeAttr(itemId)}" aria-label="Select ${escapeAttr(item.title || 'archived tab')}">
      <h3><a href="${escapeAttr(safeHref)}" target="_blank" rel="noopener">${escapeHtml(item.title)}</a> ${badge}</h3>
    </div>
    <div class="archive-meta">${escapeHtml(item.domain)} · Opened ${formatDateTime(item.openedAt)} · Archived ${formatDateTime(item.archivedAt)}</div>
    <div class="archive-preview">${escapeHtml(preview)}</div>
    <div class="archive-actions">
      <button type="button" data-action="open" data-url="${escapeAttr(safeHref)}">Open</button>
      <button type="button" class="primary" data-action="open-remove" data-url="${escapeAttr(safeHref)}" data-id="${escapeAttr(itemId)}">Open &amp; remove</button>
      <button type="button" data-action="copy" data-url="${escapeAttr(item.url)}">Copy URL</button>
      <button type="button" class="danger" data-action="delete" data-id="${escapeAttr(itemId)}">Delete</button>
    </div>
  `;

  const checkbox = card.querySelector('.item-select');
  checkbox.addEventListener('click', (e) => {
    const checked = checkbox.checked;
    if (e.shiftKey && lastClickedId && lastClickedId !== itemId) {
      const start = visibleItemsOrder.indexOf(lastClickedId);
      const end = visibleItemsOrder.indexOf(itemId);
      if (start !== -1 && end !== -1) {
        const [from, to] = start < end ? [start, end] : [end, start];
        for (let i = from; i <= to; i += 1) {
          if (checked) selectedIds.add(visibleItemsOrder[i]);
          else selectedIds.delete(visibleItemsOrder[i]);
        }
        lastClickedId = itemId;
        updateSelectionUi();
        return;
      }
    }

    if (checked) selectedIds.add(itemId);
    else selectedIds.delete(itemId);
    lastClickedId = itemId;
    updateSelectionUi();
  });

  card.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;

    const action = btn.dataset.action;
    if (action === 'open') {
      if (btn.dataset.url !== '#') chrome.tabs.create({ url: btn.dataset.url });
    } else if (action === 'open-remove') {
      if (btn.dataset.url !== '#') chrome.tabs.create({ url: btn.dataset.url });
      await removeArchiveEntries([btn.dataset.id]);
    } else if (action === 'copy') {
      await navigator.clipboard.writeText(btn.dataset.url);
    } else if (action === 'delete') {
      if (confirm('Delete this archive entry?')) {
        await removeArchiveEntries([btn.dataset.id]);
      }
    }
  });

  return card;
}

function toggleSelectAll(forceChecked) {
  const shouldSelectAll =
    typeof forceChecked === 'boolean'
      ? forceChecked
      : selectedIds.size < visibleItemsOrder.length;

  if (shouldSelectAll) {
    for (const id of visibleItemsOrder) selectedIds.add(id);
  } else {
    selectedIds.clear();
  }
  lastClickedId = null;
  updateSelectionUi();
}

function clearSelection() {
  selectedIds.clear();
  lastClickedId = null;
  updateSelectionUi();
}

async function handleBulkOpenRemove() {
  const ids = visibleItemsOrder.filter((id) => selectedIds.has(id));
  if (ids.length === 0) return;

  if (ids.length > 5 && !confirm(`Open and remove ${ids.length} tabs?`)) {
    return;
  }

  const byId = new Map(allArchives.map((a) => [String(a.id), a]));
  for (const id of ids) {
    const item = byId.get(id);
    const url = item ? safeExternalUrl(item.url) : '#';
    if (url !== '#') {
      chrome.tabs.create({ url, active: false });
    }
  }

  await removeArchiveEntries(ids);
}

async function handleBulkDelete() {
  const ids = visibleItemsOrder.filter((id) => selectedIds.has(id));
  if (ids.length === 0) return;

  const label = ids.length === 1 ? '1 archived entry' : `${ids.length} archived entries`;
  if (!confirm(`Delete ${label}?`)) return;

  await removeArchiveEntries(ids);
}

function bindEvents() {
  searchInput.addEventListener('input', render);
  domainFilter.addEventListener('change', render);

  selectAllCheckbox.addEventListener('change', () => {
    toggleSelectAll(selectAllCheckbox.checked);
  });

  clearSelectionBtn.addEventListener('click', clearSelection);
  bulkOpenRemoveBtn.addEventListener('click', handleBulkOpenRemove);
  bulkDeleteBtn.addEventListener('click', handleBulkDelete);

  floatingSelectAllBtn?.addEventListener('click', () => toggleSelectAll());
  floatingClearBtn?.addEventListener('click', clearSelection);
  floatingOpenRemoveBtn?.addEventListener('click', handleBulkOpenRemove);
  floatingDeleteBtn?.addEventListener('click', handleBulkDelete);

  document.getElementById('reauth-sync-btn')?.addEventListener('click', async () => {
    if (cachedSyncHandle) {
      try {
        const perm = await cachedSyncHandle.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
          await refreshArchives({ sync: true, interactive: false });
          return;
        }
      } catch {
        // Stale handle or permission prompt blocked; fall back to picking the folder
      }
    }

    try {
      await pickSyncDirectory();
      await refreshArchives({ sync: true, interactive: false });
    } catch (err) {
      if (err.name !== 'AbortError' && syncBannerText) {
        syncBannerText.textContent = `Could not authorize sync folder: ${err.message}`;
      }
    }
  });

  document.getElementById('relink-sync-btn')?.addEventListener('click', async () => {
    try {
      await pickSyncDirectory();
      await refreshArchives({ sync: true, interactive: false });
    } catch (err) {
      if (err.name !== 'AbortError' && syncBannerText) {
        syncBannerText.textContent = `Could not link sync folder: ${err.message}`;
      }
    }
  });

  document.getElementById('export-btn').addEventListener('click', async () => {
    try {
      await exportArchivesToFile(allArchives);
    } catch (err) {
      if (err.name !== 'AbortError') alert(`Export failed: ${err.message}`);
    }
  });

  document.getElementById('import-btn').addEventListener('click', async () => {
    try {
      const imported = await importArchivesFromFile();
      allArchives = await mergeArchives(imported);
      await refreshArchives({ sync: true, interactive: false });
      alert(`Imported. ${allArchives.length} total archives.`);
    } catch (err) {
      if (err.name !== 'AbortError') alert(`Import failed: ${err.message}`);
    }
  });

  window.addEventListener('tabman:tabchange', (e) => {
    if (e.detail?.tab === 'archive') {
      refreshArchives({ sync: true, interactive: false });
      updateScheduleInfo();
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === 'archivesUpdated') {
      refreshArchives({ sync: false });
      updateScheduleInfo();
    } else if (message.action === 'switchTab' && message.tab) {
      setActiveTab(message.tab);
    }
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, '&#39;');
}

init();
