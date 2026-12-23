(() => {
  'use strict';
  const list = document.getElementById('connections');
  const states = new Map([
    ['connected', ['已连接', 'ok']], ['waiting', ['登录待核实', 'warn']],
    ['signedOut', ['未登录', 'warn']], ['offline', ['未连接', 'warn']],
    ['unknown', ['待核实', 'neutral']]
  ]);
  function activeMerchants() {
    const platforms = [];
    for (const view of chrome.extension.getViews({type: 'tab'})) {
      if (view.location.href !== chrome.runtime.getURL('options.html')) continue;
      const name = view.document.getElementById('merchant')?.dataset.activePlatform;
      if (name) platforms.push({name, state: 'waiting'});
    }
    return platforms;
  }
  let previous;
  function render({deskOnline, platforms} = {}) {
    const desk = '中台工作台';
    const rows = new Map([[desk, deskOnline === true ? ['可访问', 'ok'] :
      states.get(deskOnline === false ? 'offline' : 'unknown')]]);
    const sources = Array.isArray(platforms) ? platforms.concat(activeMerchants()) : [];
    for (const item of sources) {
      const name = item?.name;
      if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name === desk ||
          name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name)) continue;
      const status = states.get(item.state) ?? states.get('unknown');
      rows.set(name, rows.has(name) && rows.get(name) !== status ? states.get('unknown') : status);
    }
    const key = JSON.stringify([...rows]);
    if (key === previous) return;
    previous = key;
    list.replaceChildren(...Array.from(rows, ([name, [description, tone]]) => {
      const row = document.createElement('div');
      const label = document.createElement('dt');
      const status = document.createElement('dd');
      label.textContent = name;
      status.textContent = description;
      status.dataset.tone = tone;
      row.className = 'row';
      row.append(label, status);
      return row;
    }));
  }
  let pending;
  function invalidate() {
    window.clearTimeout(pending);
    pending = undefined;
    render();
  }
  async function refresh() {
    if (pending !== undefined) return;
    const request = pending = window.setTimeout(invalidate, 8000);
    let response;
    try { response = await chrome.runtime.sendMessage({kind: 'status'}); }
    catch { /* No verified connections. */ }
    if (pending !== request) return;
    window.clearTimeout(request);
    pending = undefined;
    render(response ?? {});
  }
  function reset() {
    invalidate();
    refresh();
  }
  function onMessage(message, sender) {
    if (sender.id !== chrome.runtime.id || sender.tab || message?.kind !== 'workstation-device-changed') return;
    reset();
  }
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.permissions?.onAdded?.addListener(reset);
  chrome.permissions?.onRemoved?.addListener(reset);
  reset();
  const timer = setInterval(refresh, 1000);
  window.addEventListener('pagehide', () => {
    clearInterval(timer);
    window.clearTimeout(pending);
    pending = undefined;
    chrome.runtime.onMessage.removeListener(onMessage);
    chrome.permissions?.onAdded?.removeListener(reset);
    chrome.permissions?.onRemoved?.removeListener(reset);
  }, {once: true});
})();
