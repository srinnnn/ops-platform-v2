(() => {
  'use strict';
  const list = document.getElementById('connections');
  const states = new Map([
    ['connected', ['已连接', 'ok']], ['waiting', ['登录待核实', 'warn']],
    ['signedOut', ['请登录', 'warn']], ['offline', ['未连接', 'warn']],
    ['unknown', ['待核实', 'neutral']]
  ]);
  const bape = document.getElementById('bape-state');
  const hint = document.getElementById('bape-hint');
  const options = document.getElementById('open-options');
  const error = document.getElementById('options-error');
  const authorize = '展开「商家网站授权与检查」，选择「BAPE 智慧商城」，点「授权并检查商家页」。';
  const guidance = new Map([
    ['unregistered', ['本机未登记', '请先点「登记本机接收复查任务」，在中台确认。']],
    ['approval', ['等待本人确认', '请回中台确认登记。找不到确认页时，在扩展选项点「打开确认页」。']],
    ['permission', ['商城未授权', authorize]],
    ['offline', ['暂时无法接单', '请登录中台，在扩展选项点「核实状态」。']],
    ['ready', ['可接单', '请登录智慧商城，保持商品库或销售价页打开，回中台逐单确认导出。']],
    ['pauseUnconfirmed', ['停收待确认', '请在扩展选项核对原任务，点「重新确认停收」。']],
    ['revoking', ['解除登记待确认', '请在扩展选项点「核实状态」，不要重复登记。']],
    ['paused', ['已暂停接单', '请在扩展选项点「恢复连接」。']],
    ['switched', ['使用人已变更', '请由原使用人登录中台，核实原单和登记。']],
    ['expired', ['登记已过期', '请在扩展选项核实原登记后重新登记。']],
    ['busy', ['本机正忙', '请在中台核实原单，等处理结束后再接单。']],
    ['denied', ['接单受限', '请核实本机登记和中台的 BAPE 核价权限。']],
    ['upgrade', ['登记需要更新', '请先核实原单，完成后在扩展选项重新登记。']],
    ['unknown', ['接单待核实', '请在扩展选项核实登记和商城授权，避免重复登记。']]
  ]);
  let deskReachable, setup, checking;
  function renderSetup() {
    if (setup === undefined) return;
    let {state, permission} = setup;
    if (state === 'ready' && (permission !== true || deskReachable !== true)) state = 'unknown';
    if (!guidance.has(state)) state = 'unknown';
    let [label, detail] = guidance.get(state);
    if (state === 'unregistered' && permission !== true) {
      detail += permission === false ? '再' + authorize : '再核实「BAPE 智慧商城」授权。';
    }
    if (bape.textContent === label && hint.textContent === detail) return;
    bape.textContent = label;
    bape.dataset.tone = state === 'ready' ? 'ok' : state === 'unknown' ? 'neutral' : 'warn';
    hint.textContent = detail;
  }
  async function refreshSetup() {
    if (checking) return;
    const request = checking = {disconnected: deskReachable === false};
    const finish = result => {
      if (checking !== request) return;
      checking = undefined;
      setup = request.disconnected && result?.state === 'ready' ? {} : result ?? {};
      renderSetup();
    };
    const timeout = window.setTimeout(finish, 8000);
    try { finish(await chrome.runtime.sendMessage({kind: 'bape-setup'})); }
    catch { finish(); }
    finally { window.clearTimeout(timeout); }
  }
  function resetSetup() {
    checking = setup = undefined;
    bape.textContent = '正在核实';
    bape.dataset.tone = 'neutral';
    hint.textContent = error.textContent = '';
    refreshSetup();
  }
  options.onclick = async () => {
    options.disabled = true;
    error.textContent = '';
    try { await chrome.runtime.openOptionsPage(); }
    catch { error.textContent = '未能打开。请右键点击插件图标，选择「选项」。'; }
    finally { options.disabled = false; }
  };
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
  async function refresh() {
    if (pending) return;
    const request = pending = {};
    let response;
    try { response = await chrome.runtime.sendMessage({kind: 'status'}); }
    catch { /* No verified connections. */ }
    if (pending !== request) return;
    pending = undefined;
    deskReachable = response?.deskOnline === true;
    // A connection that returns after a disconnect needs a fresh setup check.
    if (!deskReachable) {
      if (checking) checking.disconnected = true;
      if (setup?.state === 'ready') setup = {};
    }
    renderSetup();
    render(response ?? {});
  }
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== chrome.runtime.id || sender.tab || message?.kind !== 'workstation-device-changed') return;
    pending = undefined;
    deskReachable = undefined;
    render();
    refresh();
    resetSetup();
  });
  render();
  refresh();
  refreshSetup();
  chrome.permissions?.onAdded?.addListener(resetSetup);
  chrome.permissions?.onRemoved?.addListener(resetSetup);
  const timer = setInterval(refresh, 1000);
  const setupTimer = setInterval(refreshSetup, 15000);
  window.addEventListener('pagehide', () => {
    pending = checking = undefined;
    clearInterval(timer);
    clearInterval(setupTimer);
    chrome.permissions?.onAdded?.removeListener(resetSetup);
    chrome.permissions?.onRemoved?.removeListener(resetSetup);
  }, {once: true});
})();
