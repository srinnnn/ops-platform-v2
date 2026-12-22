(() => {
  'use strict';
  const origin = 'https://pioneer.baozun.com';
  if (window !== window.top || location.origin !== origin) return;
  const shops = {
    ANF: {name: 'ANF微信小程序旗舰店', id: 'ANF0S01'},
    HCO: {name: 'HCO微信小程序旗舰店', id: 'HCO0S01'}
  };
  const refresh = '请重新打开活动详情，确认店铺和活动编号后再读取。';
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const find = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
  const text = node => node.innerText.trim();
  const same = (a, b) => a.length === b.length && a.every((code, i) => code === b[i]);
  class ReadError extends Error {}
  class LoginError extends ReadError {}
  function requireFact(condition, message) {
    if (!condition) throw new ReadError(message);
  }

  function inspect(request) {
    if (location.origin !== origin || !['ANF', 'HCO'].includes(request.brand) ||
        typeof request.activityId !== 'string' || !/^P[0-9]{1,79}$/.test(request.activityId)) return 'other';
    const mains = find(document, 'main');
    if (mains.length !== 1) return 'other';
    const detail = text(mains[0]);
    const ids = [...detail.matchAll(/促销ID[:：]\s*(P\d+)\b/g)];
    if (ids.length !== 1 || ids[0][1] !== request.activityId || !detail.includes('促销详情') ||
        !/展示标签[:：]/.test(detail) || !/有效日期[:：]/.test(detail)) return 'other';
    const selected = find(document, '.unex-org-select .ant-select-selection-selected-value');
    const scope = detail.match(/适用店铺\s*店铺范围[:：]\s*([\s\S]*?)\s*可见范围/);
    const shop = shops[request.brand].name;
    return selected.length === 1 && text(selected[0]) === shop &&
      scope?.[1].includes('以下指定店铺') && scope[1].includes(shop) ? 'matched' : 'shop';
  }

  function dialog() {
    const open = find(document, '[role="dialog"]');
    requireFact(open.length <= 1, 'Pioneer 有多个弹窗。请只保留当前活动的商品预览。');
    return open[0];
  }
  function previewButton(root) {
    const buttons = find(root, 'button, [role="button"]').filter(node => text(node) === '预览筛选结果');
    requireFact(buttons.length <= 1, '商品预览按钮不唯一。' + refresh);
    return buttons[0];
  }
  function click(control) {
    requireFact(control && visible(control) && !control.closest('a[href]:not([href="#"]), [disabled], [aria-disabled="true"]') &&
      !control.closest('form button:not([type="button"])'), '只读预览暂不可用。请手动打开“查看已选分类”后再读取。');
    control.click();
  }

  function snapshot(root, expected) {
    if (find(root, '.ant-spin-spinning').length) return;
    const pagers = find(root, '.ant-pagination');
    requireFact(pagers.length <= 1, '商品预览有多个分页区域。' + refresh);
    if (!pagers.length) return;
    const pager = pagers[0];
    const count = text(pager).match(/共\s*(\d+)\s*条/);
    if (!count) return;
    const total = Number(count[1]);
    const rows = find(root, 'tr.ant-table-row');
    // Some tables initially paint "共 0 条" before the first response arrives.
    if (!total) return;
    requireFact(total <= 100000, '商品超过 10 万条，当前插件无法完整读取。');
    if (!rows.length) return;
    const active = find(pager, '.ant-pagination-item-active');
    const number = active.length === 1 ? Number(text(active[0])) : !active.length && total === rows.length ? 1 : NaN;
    if (number !== expected) return;
    const headers = find(root, 'th').map(text);
    requireFact(same(headers, ['商品信息', '商品名称', '销售价', '上下架状态']),
      'Pioneer 商品预览的表头无法识别。请确认已打开“查看已选分类”里的商品预览。');
    const codes = rows.map(row => {
      const code = row.querySelector('td')?.innerText.match(/SPU编码:\s*(\S+)/)?.[1];
      requireFact(code && !/^#|[\u0000-\u001f\u007f-\u009f]/.test(code) && [...code].length <= 128,
        '部分商品缺少完整的 SPU 编码。请核对 Pioneer 商品预览。');
      return code;
    });
    const next = find(pager, '.ant-pagination-next');
    requireFact(next.length === 1, '商品预览缺少可核实的翻页状态。' + refresh);
    const sizeText = find(pager, '.ant-pagination-options-size-changer').map(text).join('');
    const size = sizeText.match(/(?:^|\D)(100|50|20|10)(?!\d)/);
    return {pager, number, codes, total, size: size && Number(size[1]), next: next[0],
      last: next[0].classList.contains('ant-pagination-disabled')};
  }

  async function collect(request, signal, progress) {
    const deadline = Date.now() + 900000;
    function check() {
      signal.throwIfAborted();
      requireFact(Date.now() < deadline, '商品读取超时。请检查 Pioneer 登录状态和商品范围后重试。');
      const state = sessionState();
      if (state === 'login') throw new LoginError('Pioneer 登录失效，请完成登录后重新核对商品范围。');
      requireFact(!state, 'Pioneer 提示权限不足或读取出错。请确认登录有效，重新打开活动详情后再读取。');
      requireFact(inspect(request) === 'matched', 'Pioneer 店铺或活动详情已变化，读取已停止。' + refresh);
    }
    // Observe before clicking so even a synchronous table refresh is accounted for.
    function observe(control, read, timeoutMessage, openMenu = false) {
      return new Promise((resolve, reject) => {
        const observer = new MutationObserver(test);
        const timeout = setTimeout(() => finish(new ReadError(timeoutMessage())), 30000);
        function cancel() { finish(signal.reason); }
        function finish(error, value) {
          observer.disconnect();
          clearTimeout(timeout);
          signal.removeEventListener('abort', cancel);
          if (error) reject(error);
          else resolve(value);
        }
        function test() {
          try {
            check();
            const result = read();
            if (result) finish(null, result);
          } catch (error) { finish(error); }
        }
        try {
          check();
          signal.addEventListener('abort', cancel, {once: true});
          observer.observe(document.body, {childList: true, characterData: true, attributes: true,
            attributeFilter: ['class', 'style', 'disabled', 'aria-disabled'], subtree: true});
          if (openMenu) {
            // The Ant selector opens on mousedown, older versions open on click.
            requireFact(visible(control) && !control.closest('a[href],button,form,[disabled],[aria-disabled="true"]'),
              '无法选择每页条数。' + refresh);
            control.dispatchEvent(new window.MouseEvent('mousedown', {bubbles: true, button: 0}));
            if (control.isConnected && control.getAttribute('aria-expanded') !== 'true') click(control);
          } else click(control);
        } catch (error) { finish(error); }
      });
    }

    check();
    const category = find(document.querySelector('main'), 'a, button, [role="button"], span, div')
      .filter(node => text(node) === '查看已选分类' && !Array.from(node.children).some(child => text(child) === '查看已选分类'));
    requireFact(category.length === 1, '没有找到唯一的“查看已选分类”。请确认活动使用了指定分类，并打开商品预览。');
    if (!dialog()) {
      progress('正在打开活动的商品范围。');
      await observe(category[0], () => {
        const root = dialog();
        const button = root && previewButton(root);
        return button && !button.disabled && button;
      }, () => '未能打开商品范围。请在 Pioneer 点“查看已选分类”，再回中台读取。');
    }

    function load(control, number, previous, preview = false) {
      const root = dialog();
      // On a single page the codes do not change. A spinner disappearing over
      // the old rows cannot prove that a new preview has actually been loaded.
      const oldRows = preview && !previous ? new Set(root.querySelectorAll('tr.ant-table-row')) : undefined;
      return observe(control, () => {
        requireFact(dialog() === root, '商品预览已关闭或切换。' + refresh);
        if (oldRows?.size && find(root, 'tr.ant-table-row').some(row => oldRows.has(row))) return;
        const page = snapshot(root, number);
        if (!page || (previous && same(page.codes, previous.codes))) return;
        return page;
      }, () => {
        const pagers = find(root, '.ant-pagination');
        if (pagers.length === 1 && /共\s*0\s*条/.test(text(pagers[0])) &&
            !find(root, 'tr.ant-table-row, .ant-spin-spinning').length) {
          return '商品预览显示 0 条，无法核对。请先在 Pioneer 确认当前活动的商品范围。';
        }
        return '未能确认第 ' + number + ' 页已重新加载，可能是登录过期、页面重复或加载超时。请重新打开商品预览。';
      });
    }
    function preview(previous) {
      const root = dialog();
      const control = root && previewButton(root);
      requireFact(control, '请只保留“查看已选分类”弹窗，并确认可点击“预览筛选结果”。');
      return load(control, 1, previous, true);
    }

    async function hundred(first) {
      if (first.last || first.size === 100 || first.codes.length >= 100) return first;
      const root = dialog();
      const changers = find(first.pager, '.ant-pagination-options-size-changer');
      if (!changers.length) return first;
      const message = '未能切换到每页 100 条。请在商品预览中选择每页 100 条，回到首页后重试。';
      requireFact(changers.length === 1, message);
      const changer = changers[0];
      const trigger = find(changer, '.ant-select-selection, .ant-select-selector')[0] || changer;
      if (!trigger.matches('.ant-select-selection, .ant-select-selector, [role="combobox"]') &&
          !trigger.querySelector('[role="combobox"]')) return first;
      const existing = new Set(find(document, '[role="option"], .ant-select-item-option'));
      progress('正在切换到每页 100 条。');
      const option = await observe(trigger, () => {
        requireFact(dialog() === root && root.contains(changer), message);
        const owner = changer.querySelector('[aria-controls],[aria-owns]') || changer;
        const listId = owner.getAttribute('aria-controls') || owner.getAttribute('aria-owns');
        const list = listId && document.getElementById(listId);
        const menu = list?.closest('.ant-select-dropdown') || list;
        const candidates = find(menu || document, '[role="option"], .ant-select-item-option')
          .filter(node => !existing.has(node) && /^每页\s*100\s*条$/.test(text(node)));
        requireFact(candidates.length <= 1, message);
        return candidates[0];
      }, () => message, true);
      return observe(option, () => {
        requireFact(dialog() === root, refresh);
        const page = snapshot(root, 1);
        if (!page || page.size !== 100 || page.codes.length !== Math.min(100, first.total)) return;
        requireFact(page.total === first.total && same(first.codes, page.codes.slice(0, first.codes.length)),
          '切换分页后商品范围发生变化。' + refresh);
        return page;
      }, () => message);
    }

    progress('正在读取商品预览。');
    let page = await hundred(await preview());
    const total = page.total;
    const size = page.size || page.codes.length;
    const lastNumber = Math.ceil(total / size);
    requireFact(size <= 100 && lastNumber <= 10000, '分页数量或每页条数超出范围。请在 Pioneer 选择每页 100 条再读取。');
    function validate(current) {
      requireFact(current.total === total && (!current.size || current.size === size), '商品总数或分页大小发生变化。' + refresh);
      requireFact(current.last === (current.number === lastNumber) &&
        current.codes.length === Math.min(size, total - (current.number - 1) * size),
        '商品页数或行数与预览总数不一致。' + refresh);
    }
    const pages = [], seen = new Set();
    let count = 0;
    for (;;) {
      validate(page);
      const key = JSON.stringify(page.codes);
      requireFact(!seen.has(key), 'Pioneer 返回了重复的商品页，无法确认完整性。' + refresh);
      seen.add(key);
      pages.push({number: page.number, codes: page.codes});
      count += page.codes.length;
      progress('已读取商品 ' + count + ' / ' + total + ' 条。第 ' + page.number + ' / ' + lastNumber + ' 页。');
      if (page.last) break;
      page = await load(page.next, page.number + 1, page);
    }
    requireFact(count === total, '读取条数与预览总数不符。' + refresh);

    progress('正在重新读取商品首尾页。');
    let verify = await hundred(await preview(lastNumber > 1 ? page : undefined));
    validate(verify);
    const first_codes = verify.codes;
    requireFact(same(first_codes, pages[0].codes), '商品首页已变化。' + refresh);
    while (!verify.last) {
      const links = find(verify.pager, '.ant-pagination-item-' + lastNumber);
      const jump = links.length === 1 && text(links[0]) === String(lastNumber);
      verify = await load(jump ? links[0] : verify.next, jump ? lastNumber : verify.number + 1, verify);
      validate(verify);
      requireFact(same(verify.codes, pages[verify.number - 1].codes), '商品复核时发现页面内容变化。' + refresh);
      if (!verify.last) progress('正在复核商品第 ' + verify.number + ' 页，等待末页。');
    }
    check();
    const capture = {brand: request.brand, activity_id: request.activityId, shop_id: shops[request.brand].id,
      total, pages, first_codes, last_codes: verify.codes};
    requireFact(new TextEncoder().encode(JSON.stringify(capture)).length <= 4 * 1024 * 1024 - 1024,
      '商品编码数据量过大，无法完整提交本次复查。');
    return capture;
  }

  // Navigation is reserved for the worker's own tab. A probe never changes a user tab.
  let navigation;
  function sessionState() {
    if (/^\/(?:login|signin)(?:\/|$)/i.test(location.pathname) ||
        find(document, 'input[type="password"], input[autocomplete="one-time-code"]').length) return 'login';
    const notices = find(document, '[role="alert"],[role="dialog"],.ant-message,.ant-notification-notice,.ant-result,.ant-alert,.ant-form-explain-error');
    if (notices.some(node => /重新登录|请登录|登录已?过期|登录已?失效|会话已?过期|登录超时|请先登录/.test(text(node)))) return 'login';
    if (/^\/(?:403|forbidden)(?:\/|$)/i.test(location.pathname) ||
        notices.some(node => /无权|没有权限|无权限|暂无权限|禁止访问|权限不足/.test(text(node)))) return 'denied';
    if (find(document, '.ant-message-error,.ant-notification-notice-error,.ant-alert-error,.ant-modal-confirm-error,.ant-form-explain-error').length ||
        notices.some(node => /请求失败|加载失败|查询失败/.test(text(node)))) return 'error';
  }

  function navigate(request) {
    const {brand, activityId} = request;
    if (typeof request.allowSwitch !== 'boolean' || location.origin !== origin || !['ANF', 'HCO'].includes(brand) ||
        typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId)) return 'error';
    if (busy) return 'loading';
    const state = sessionState();
    if (state) {
      if (state === 'login') navigation = undefined;
      return state;
    }
    if (!navigation) navigation = {brand, activityId};
    const job = navigation;
    if (job.brand !== brand || job.activityId !== activityId) return 'error';
    if (!['/marketing/promotion/list', '/marketing/promotion/detail', '/dashboard', '/'].includes(location.pathname)) return 'error';
    if (find(document, '.ant-spin-spinning,[role="dialog"]').length) return 'loading';
    const selected = find(document, '.unex-org-select .ant-select-selection-selected-value');
    if (selected.length !== 1 || !text(selected[0])) return 'loading';
    const shop = shops[brand].name;
    if (text(selected[0]) !== shop) {
      if (job.filled || job.opened) return 'error';
      if (!request.allowSwitch || job.switching) return 'shop';
      const boxes = find(document, '.unex-org-select [role="combobox"]');
      if (boxes.length !== 1) return 'shop';
      const box = boxes[0];
      if (!job.menu) {
        if (find(document, '[role="option"]').length) return 'error';
        job.menu = box;
        click(box);
        return 'shop';
      }
      if (box !== job.menu) return 'error';
      const listId = box.getAttribute('aria-controls') || box.getAttribute('aria-owns');
      const list = listId && document.getElementById(listId);
      if (listId && !list) return 'shop';
      const options = find(list || document, '[role="option"]');
      if (!options.length) return 'shop';
      const target = options.filter(node => {
        const label = text(node).replace(/\s+/g, '');
        return label === shop || label === shop + '店铺';
      });
      if (target.length !== 1 || target[0].matches('[aria-disabled="true"],[disabled],.ant-select-dropdown-menu-item-disabled')) return 'denied';
      job.switching = true;
      click(target[0]);
      return 'shop';
    }
    // Never reuse rows rendered before the store change. Worker reloads the list.
    if (job.menu || location.pathname === '/dashboard' || location.pathname === '/') return 'other';
    const mains = find(document, 'main');
    if (mains.length !== 1) return 'loading';
    const main = mains[0];
    if (location.pathname === '/marketing/promotion/detail' || job.opened) {
      if (location.pathname === '/marketing/promotion/detail') {
        const params = new window.URLSearchParams(location.search);
        if (params.get('id') !== activityId || params.get('isView') !== 'true') return 'error';
      }
      const detail = inspect(request);
      if (detail === 'shop') return 'denied';
      return detail === 'matched' ? 'matched' : 'loading';
    }

    const items = find(main, 'form .ant-form-item').filter(item =>
      /^促销ID[:：]$/.test(text(item).replace(/\s+/g, '')));
    if (items.length !== 1) return 'loading';
    const fields = find(items[0], 'input:not([type]),input[type="text"],input[type="search"]');
    const pager = find(main, '.ant-pagination');
    if (fields.length !== 1 || fields[0].disabled || fields[0].readOnly || pager.length !== 1) return 'loading';
    const input = fields[0];
    if (!job.filled) {
      job.filled = input;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, activityId);
      input.dispatchEvent(new window.Event('input', {bubbles: true}));
      return 'loading';
    }
    if (input !== job.filled || input.value !== activityId) return 'error';
    const rows = find(main, 'tr.ant-table-row');
    const unique = /共\s*1\s*条/.test(text(pager[0])) && rows.length === 1 &&
      rows[0].getAttribute('data-row-key') === activityId &&
      find(rows[0], 'td').some(cell => text(cell) === activityId);
    if (!job.queried || !unique && !job.retried && Date.now() - job.queried >= 15000) {
      const buttons = find(main, 'button').filter(button => text(button).replace(/\s+/g, '') === '查询');
      if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute('aria-disabled') === 'true') return 'loading';
      const form = buttons[0].closest('form');
      if (form && form !== input.form) return 'error';
      job.retried = Boolean(job.queried);
      job.queried = Date.now();
      buttons[0].click();
      return 'loading';
    }
    if (!unique) return job.retried && Date.now() - job.queried >= 15000 ? 'error' : 'loading';
    const view = find(rows[0], 'a,button,[role="button"]').filter(node => text(node) === '查看');
    if (view.length !== 1) return 'error';
    job.opened = true;
    click(view[0]);
    return 'loading';
  }

  let busy = false;
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return;
    if (message?.kind === 'probe') reply(sessionState() || inspect(message));
    if (message?.kind === 'navigate') {
      try { reply(navigate(message)); } catch { reply('error'); }
    }
  });
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'anf-pioneer' || port.sender?.id !== chrome.runtime.id || port.sender.tab) {
      port.disconnect();
      return;
    }
    const controller = new AbortController();
    port.onDisconnect.addListener(() => controller.abort());
    port.onMessage.addListener(async request => {
      if (busy) {
        port.postMessage({kind: 'result', ok: false, message: '这个 Pioneer 页面正在读取商品，请等本次读取结束。'});
        return;
      }
      busy = true;
      const send = message => { if (!controller.signal.aborted) port.postMessage(message); };
      try {
        const capture = await collect(request, controller.signal, message => send({kind: 'progress', message}));
        send({kind: 'result', ok: true, capture});
      } catch (error) {
        if (error instanceof LoginError) {
          navigation = undefined;
          send({kind: 'result', ok: false, reason: 'login', message: error.message});
        } else send({kind: 'result', ok: false, message: error instanceof ReadError ? error.message : '无法确认商品预览内容。' + refresh});
      } finally {
        busy = false;
      }
    });
  });
})();
