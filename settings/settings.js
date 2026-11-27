import { getSettings, saveSettings, pickSyncDirectory } from '../lib/storage.js';
import { validateApiKey, getDefaultModel, getAllDefaultModels } from '../lib/ai.js';
import { DEFAULT_SETTINGS, formatDateTime, formatRelativeTime } from '../lib/constants.js';
import { TAB_GROUP_COLORS } from '../lib/tab-context.js';

const API_KEY_PLACEHOLDERS = {
  openai: 'sk-...',
  openrouter: 'sk-or-v1-...',
  gemini: 'AIza...',
  azure: 'Azure API key',
};

const fields = {
  idleDays: document.getElementById('idle-days'),
  ignoredUrls: document.getElementById('ignored-urls'),
  aiEnabled: document.getElementById('ai-enabled'),
  aiProvider: document.getElementById('ai-provider'),
  apiKey: document.getElementById('api-key'),
  aiModel: document.getElementById('ai-model'),
  azureEndpoint: document.getElementById('azure-endpoint'),
  azureDeployment: document.getElementById('azure-deployment'),
};

async function loadSettings() {
  const settings = await getSettings();
  fields.idleDays.value = settings.idleDays;
  fields.ignoredUrls.value = (settings.ignoredUrls || []).join('\n');
  fields.aiEnabled.checked = settings.aiEnabled;
  fields.aiProvider.value = settings.aiProvider;
  fields.apiKey.value = settings.apiKey || '';
  fields.aiModel.value = settings.aiModel || '';

  const stored = await chrome.storage.local.get(['azureEndpoint', 'azureDeployment']);
  fields.azureEndpoint.value = stored.azureEndpoint || '';
  fields.azureDeployment.value = stored.azureDeployment || '';

  updateProviderUi();
  refreshTrackedTabs();
}

function updateProviderUi() {
  const provider = fields.aiProvider.value;
  document.getElementById('azure-fields').hidden = provider !== 'azure';
  fields.apiKey.placeholder = API_KEY_PLACEHOLDERS[provider] || 'API key';
  fields.aiModel.placeholder = `Default: ${getDefaultModel(provider)}`;
}

function showStatus(el, message, type = 'info') {
  el.textContent = message;
  el.className = `status ${type}`;
  el.hidden = false;
}

async function sendRuntimeMessage(payload) {
  try {
    return await chrome.runtime.sendMessage(payload);
  } catch (err) {
    const msg = err?.message || 'Background worker unavailable';
    if (msg.includes('message channel closed') || msg.includes('Receiving end does not exist')) {
      return {
        success: false,
        error: 'Background worker restarted or timed out. Click Reload on Tabman in edge://extensions and try again.',
      };
    }
    return { success: false, error: msg };
  }
}

async function collectSettings() {
  const rawDays = fields.idleDays.value.trim();
  const parsedDays = Number(rawDays);
  const idleDays =
    rawDays !== '' && Number.isFinite(parsedDays)
      ? Math.max(0, parsedDays)
      : DEFAULT_SETTINGS.idleDays;

  const ignoredUrls = fields.ignoredUrls.value
    .split(/[\n,]+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const settings = {
    idleDays,
    ignoredUrls,
    aiEnabled: fields.aiEnabled.checked,
    aiProvider: fields.aiProvider.value,
    apiKey: fields.apiKey.value.trim(),
    aiModel: fields.aiModel.value.trim(),
  };

  await chrome.storage.local.set({
    azureEndpoint: fields.azureEndpoint.value.trim(),
    azureDeployment: fields.azureDeployment.value.trim(),
  });

  return settings;
}

function formatLastActive(t) {
  if (t.lastAccessedAt != null) {
    return `${formatRelativeTime(t.lastAccessedAt)} (${formatDateTime(t.lastAccessedAt)})`;
  }
  if (t.trackedSince != null) {
    return `${formatRelativeTime(t.trackedSince)} (${formatDateTime(t.trackedSince)})`;
  }
  return 'Not tracked yet';
}

function formatIdleStatus(t) {
  if (!t.tracked) return 'Pending';
  if (t.pinned) return 'Pinned (kept)';
  return t.eligible ? 'Ready' : `${t.idleDays}d idle`;
}

function formatTabContext(t) {
  const windowLabel = t.windowId != null ? `Window ${t.windowId}` : 'Window ?';

  if (t.groupId != null) {
    const title = t.groupTitle?.trim() || `Group ${t.groupId}`;
    const color = TAB_GROUP_COLORS[t.groupColor] || TAB_GROUP_COLORS.grey;
    return `<span class="tab-context">${escapeHtml(windowLabel)} · <span class="group-dot" style="background:${color}"></span>${escapeHtml(title)}</span>`;
  }

  return `<span class="tab-context">${escapeHtml(windowLabel)} · Ungrouped</span>`;
}

async function refreshTrackedTabs() {
  const listEl = document.getElementById('tracked-list');
  if (!listEl) return;
  listEl.textContent = 'Loading...';

  const response = await sendRuntimeMessage({ action: 'getTrackedTabs' });

  if (response?.error) {
    listEl.textContent = `Error loading tracked tabs: ${response.error}`;
    return;
  }

  const tabs = response?.tabs || [];

  if (tabs.length === 0) {
    listEl.textContent = 'No tracked tabs.';
    return;
  }

  listEl.innerHTML = tabs
    .map(
      (t) => `
      <div class="tracked-item">
        <div>
          <strong>${escapeHtml(t.title || 'Untitled')}</strong>
          <span class="muted tab-id">#${t.tabId}</span><br>
          <span class="muted">${escapeHtml(t.url)}</span><br>
          ${formatTabContext(t)}<br>
          <span class="muted">Last visited: ${formatLastActive(t)} · ${t.snippetCaptured ? 'Context saved' : 'No snippet yet'}</span>
        </div>
        <div class="${t.eligible ? 'eligible' : 'waiting'}">
          ${formatIdleStatus(t)}
        </div>
      </div>
    `
    )
    .join('');
}

async function runArchive({ force = false } = {}) {
  const statusEl = document.getElementById('archive-status');
  showStatus(statusEl, 'Archiving...', 'info');

  await saveSettings(await collectSettings());

  const response = await sendRuntimeMessage({ action: 'archiveNow', force });

  if (!response?.success) {
    showStatus(statusEl, response?.error || 'Archive failed', 'error');
    return;
  }

  const { archived, skipped, errors } = response;
  let msg = `Archived ${archived.length} tab(s).`;
  if (skipped.length) msg += ` Skipped ${skipped.length}.`;
  if (errors.length) msg += ` ${errors.length} error(s): ${errors.map((e) => e.error).join('; ')}`;

  showStatus(statusEl, msg, errors.length ? 'error' : 'success');
  refreshTrackedTabs();
}

document.getElementById('save-settings').addEventListener('click', async () => {
  const saveStatus = document.getElementById('save-status');
  const settings = await collectSettings();
  await saveSettings(settings);

  const response = await sendRuntimeMessage({ action: 'archiveNow', force: false });
  if (!response?.success) {
    showStatus(saveStatus, `Settings saved, but archive check failed: ${response?.error || 'unknown error'}`, 'error');
    return;
  }

  let msg = 'Settings saved.';
  if (response.archived?.length > 0) {
    msg += ` Archived ${response.archived.length} idle tab(s).`;
  }

  refreshTrackedTabs();
  showStatus(saveStatus, msg, 'success');
});

document.getElementById('archive-now').addEventListener('click', () => runArchive({ force: false }));
document.getElementById('archive-test').addEventListener('click', async () => {
  if (!confirm('Archive and close ALL tracked tabs right now? This cannot be undone.')) return;
  await runArchive({ force: true });
});

document.getElementById('capture-open-tabs').addEventListener('click', async () => {
  const statusEl = document.getElementById('tracked-status');
  showStatus(statusEl, 'Capturing open tabs...', 'info');
  const response = await sendRuntimeMessage({ action: 'reconcileTabs' });
  if (!response?.success) {
    showStatus(statusEl, response?.error || 'Could not capture open tabs.', 'error');
    return;
  }
  const winLabel = response.windowCount === 1 ? 'window' : 'windows';
  showStatus(
    statusEl,
    `Tracking ${response.trackedCount} open tab(s) across ${response.windowCount} open ${winLabel} (${response.newlyAddedCount} newly added).`,
    'success'
  );
  await refreshTrackedTabs();
});

document.getElementById('refresh-tracked').addEventListener('click', refreshTrackedTabs);

document.getElementById('reset-tracking').addEventListener('click', async () => {
  if (!confirm('Clear all tab activity tracking? Archives are not deleted. Tabs will be re-tracked as you switch to them.')) return;
  const statusEl = document.getElementById('archive-status');
  const response = await sendRuntimeMessage({ action: 'resetTracking' });
  if (response?.success) {
    showStatus(statusEl, 'Tracking cleared. Open tabs re-captured with fresh timestamps.', 'success');
    refreshTrackedTabs();
  } else {
    showStatus(statusEl, response?.error || 'Could not reset tracking.', 'error');
  }
});

document.getElementById('validate-key').addEventListener('click', async () => {
  const statusEl = document.getElementById('ai-status');
  const settings = await collectSettings();
  await saveSettings(settings);

  if (!settings.apiKey) {
    showStatus(statusEl, 'Enter an API key first.', 'error');
    return;
  }

  showStatus(statusEl, 'Validating...', 'info');
  const result = await validateApiKey(settings.aiProvider, settings.apiKey, settings.aiModel);

  if (result.valid) {
    showStatus(statusEl, 'API key is valid.', 'success');
  } else {
    showStatus(statusEl, result.error, 'error');
  }
});

fields.aiProvider.addEventListener('change', () => {
  const currentModel = fields.aiModel.value.trim();
  if (getAllDefaultModels().includes(currentModel)) {
    fields.aiModel.value = '';
  }
  updateProviderUi();
});

document.getElementById('pick-folder').addEventListener('click', async () => {
  const statusEl = document.getElementById('sync-status');
  try {
    const result = await pickSyncDirectory();
    showStatus(
      statusEl,
      `Sync folder linked. ${result?.count ?? 0} archive(s) merged and synced automatically.`,
      'success'
    );
  } catch (err) {
    if (err.name !== 'AbortError') showStatus(statusEl, err.message, 'error');
  }
});

window.addEventListener('tabman:tabchange', (e) => {
  if (e.detail?.tab === 'settings') {
    refreshTrackedTabs();
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.settings?.newValue) return;
  const next = changes.settings.newValue;
  if (document.activeElement !== fields.ignoredUrls) {
    fields.ignoredUrls.value = (next.ignoredUrls || []).join('\n');
  }
  refreshTrackedTabs();
});

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

loadSettings();
