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
