/* 点图标不弹小面板，而是开一个独立标签页跑任务，避免面板一关就中断。 */
chrome.action.onClicked.addListener(async tab => {
  try {
    await chrome.storage.local.set({
      lastTab: { id: tab.id, url: tab.url || '', title: tab.title || '' }
    });
  } catch (e) { }
  await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
});
