import {
  DEFAULT_SETTINGS,
  isArchivableUrl,
  getMatchingIgnoreRules,
  normalizeUrlWithoutHash,
} from '../lib/constants.js';

const siteCard = document.getElementById('site-card');
const siteHostEl = document.getElementById('site-host');
const sitePillEl = document.getElementById('site-pill');
const siteUrlEl = document.getElementById('site-url');
const siteActionsEl = document.getElementById('site-actions');
const siteFeedbackEl = document.getElementById('site-feedback');

async function getSettings() {
  const stored = await chrome.storage.local.get(['settings']);
  return { ...DEFAULT_SETTINGS, ...stored.settings };
}

async function saveIgnoredUrls(ignoredUrls) {
  const current = await getSettings();
  await chrome.storage.local.set({
    settings: { ...current, ignoredUrls },
  });
  await chrome.runtime.sendMessage({ action: 'reconcileTabs' }).catch(() => {});
}

function showFeedback(message, type = 'success') {
  siteFeedbackEl.textContent = message;
  siteFeedbackEl.className = `status ${type}`;
  siteFeedbackEl.hidden = false;
}

function buildIgnoreOptions(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }

  const pageRule = normalizeUrlWithoutHash(url);
  const options = [];

  if (parsed.hostname) {
    const rootRule = `${parsed.origin}/`;
    const isAlreadyRoot = pageRule === rootRule;

    if (!isAlreadyRoot) {
      options.push({
        label: 'Ignore this page',
        rule: pageRule,
      });
    }

    options.push({
      label: 'Ignore domain root',
      rule: rootRule,
    });

    options.push({
      label: 'Ignore entire domain',
      rule: parsed.hostname.toLowerCase(),
    });
  } else {
    options.push({
      label: 'Ignore this page',
      rule: pageRule,
    });
  }

  return options;
}

function addActionButton(label, hint, onClick, className = 'btn') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;

  const labelSpan = document.createElement('span');
  labelSpan.textContent = label;
  btn.appendChild(labelSpan);

  if (hint) {
    const hintSpan = document.createElement('span');
    hintSpan.className = 'rule-hint';
    hintSpan.textContent = hint;
    hintSpan.title = hint;
    btn.appendChild(hintSpan);
  }

  btn.addEventListener('click', onClick);
  siteActionsEl.appendChild(btn);
}

async function renderCurrentSite() {
  const [activeTab] = await chrome.tabs
    .query({ active: true, currentWindow: true })
    .catch(() => []);
  const url = activeTab?.url || activeTab?.pendingUrl || '';
  if (!url) return;

  siteCard.hidden = false;

  if (!isArchivableUrl(url)) {
    siteHostEl.textContent = 'Browser page';
    sitePillEl.textContent = 'Ignored';
    sitePillEl.className = 'pill ignored';
    siteUrlEl.textContent = url;
    siteActionsEl.innerHTML = '';
    const note = document.createElement('div');
    note.className = 'muted';
    note.textContent = 'Internal browser and extension pages are never tracked.';
    siteActionsEl.appendChild(note);
    return;
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    siteCard.hidden = true;
    return;
  }

  const settings = await getSettings();
  const ignoredUrls = settings.ignoredUrls || [];
  const matchedRules = getMatchingIgnoreRules(url, ignoredUrls);
  const isIgnored = matchedRules.length > 0;

  siteHostEl.textContent = parsed.hostname || 'Local file';
  siteUrlEl.textContent = url;
  siteUrlEl.title = url;
  sitePillEl.textContent = isIgnored ? 'Ignored' : 'Tracked';
  sitePillEl.className = `pill ${isIgnored ? 'ignored' : 'tracked'}`;

  siteActionsEl.innerHTML = '';

  const options = buildIgnoreOptions(url);
  const existingSet = new Set(ignoredUrls.map((r) => String(r).trim()));

  for (const opt of options) {
    if (existingSet.has(opt.rule)) continue;
    addActionButton(opt.label, opt.rule, async () => {
      const latest = await getSettings();
      const next = [...new Set([...(latest.ignoredUrls || []), opt.rule])];
      await saveIgnoredUrls(next);
      showFeedback(`Added ignore rule: ${opt.rule}`, 'success');
      await renderCurrentSite();
    });
  }

  if (isIgnored) {
    const label = matchedRules.length === 1 ? 'Stop ignoring' : 'Remove matching rules';
    addActionButton(
      label,
      matchedRules[0],
      async () => {
        const latest = await getSettings();
        const toRemove = new Set(matchedRules);
        const next = (latest.ignoredUrls || []).filter((r) => !toRemove.has(String(r).trim()));
        await saveIgnoredUrls(next);
        showFeedback('Removed from ignore list. Tab is now tracked.', 'info');
        await renderCurrentSite();
      },
      'btn danger'
    );
  }
}

async function openTabmanPage(tabName) {
  const baseUrl = chrome.runtime.getURL('archive/archive.html');
  const targetUrl = `${baseUrl}#${tabName}`;

  const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
  if (existing.length > 0) {
    const tab = existing[0];
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    await chrome.runtime.sendMessage({ action: 'switchTab', tab: tabName }).catch(() => {});
    window.close();
    return;
  }

  await chrome.tabs.create({ url: targetUrl });
  window.close();
}

document.querySelectorAll('button[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => openTabmanPage(btn.dataset.tab));
});

renderCurrentSite();
