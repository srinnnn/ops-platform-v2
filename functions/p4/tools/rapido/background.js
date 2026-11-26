import './coupon/worker.js';
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('app.html');
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find(t => t.url === url);
  if (tab) { await chrome.tabs.update(tab.id, {active: true}); await chrome.windows.update(tab.windowId, {focused: true}); }
  else await chrome.tabs.create({url});
});
