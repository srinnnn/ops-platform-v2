// MV3 loads this file as a classic content script in the isolated world.
(() => {
  const wrong = {status: 'WRONG_PAGE'};
  const incomplete = {status: 'incomplete'};
  const layouts = [
    {kind: 'coupon', fields: ['优惠券名称', '优惠券ID', '操作']},
    {kind: 'web-tasks', fields: ['任务名称', '状态', '操作']},
    {kind: 'coupon-products', fields: ['已选商品', '价格']}
  ];
  function visible(root, selector) {
    return [...root.querySelectorAll(selector)].filter(node =>
      !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
      node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}));
  }

  function readDetail(titles) {
    const query = new URLSearchParams(location.search);
    const id = query.get('id')?.trim();
    if (query.getAll('preview').length !== 1 || query.get('preview') !== 'true' ||
        query.getAll('id').length !== 1 || !id) return wrong;
    const editors = visible(document, '#klein-form_chatMsg [contenteditable]');
    if (titles.length !== 1 || editors.length !== 1 ||
        editors[0].querySelector('img,svg,video,audio,[contenteditable="false"]')) return incomplete;
    function time(placeholder) {
      const inputs = visible(document, '#klein-form_taskTime input[placeholder="' + placeholder + '"]');
      return inputs.length === 1 ? inputs[0].value.trim() : '';
    }
    return {kind: 'web-detail', detail: {
      id, title: titles[0].value?.trim(), message: editors[0].innerText.trim(),
      startTime: time('开始时间'), endTime: time('结束时间')
    }};
  }

  function specifiedProducts(table) {
    const field = table.closest('.klein-form-item');
    if (!field || visible(field, 'label').filter(label => label.innerText.trim() === '适用商品').length !== 1)
      return false;
    const selected = visible(field, 'label.klein-radio-wrapper')
      .filter(label => label.querySelector('input[type=radio]')?.checked);
    return selected.length === 1 && selected[0].innerText.trim() === '指定商品';
  }

  function readList() {
    const matches = [];
    for (const table of visible(document, 'table')) {
      const headers = visible(table, ':scope > thead > tr > th');
      const names = headers.map(cell => cell.innerText.replace(/\s+/gu, ''));
      for (const layout of layouts) {
        if (layout.fields.every(name => names.includes(name))) matches.push({table, headers, names, ...layout});
      }
    }
    if (!matches.length) return wrong;
    if (matches.length !== 1) return incomplete;
    const [{table, headers, names, kind, fields}] = matches;
    const spanned = cell => cell.colSpan !== 1 || cell.rowSpan !== 1;
    if (visible(table, ':scope > thead > tr').length !== 1 || headers.some(spanned) ||
        fields.some(field => names.indexOf(field) !== names.lastIndexOf(field))) return incomplete;
    const wrapper = table.closest('.klein-table-wrapper') || table.closest('.klein-table');
    if (!wrapper || visible(wrapper, 'table').length !== 1) return incomplete;
    const pagers = visible(wrapper, 'ul.klein-pagination');
    if (pagers.length !== 1 || pagers[0].closest('table') ||
        pagers[0].closest('.klein-table-wrapper') !== table.closest('.klein-table-wrapper')) return incomplete;
    const totals = [...pagers[0].innerText.matchAll(/共\s*(\d+)\s*条/gu)];
    if (totals.length !== 1) return incomplete;
    if (kind === 'coupon-products' && !specifiedProducts(table)) return incomplete;
    if (kind === 'web-tasks') {
      const tabs = visible(document, '[role="tab"][aria-selected="true"]');
      if (tabs.length && !tabs.some(tab => tab.innerText.trim() === '生效中')) return incomplete;
    }

    const rows = [];
    for (const row of visible(table, ':scope > tbody > tr')) {
      const cells = visible(row, ':scope > td');
      if (cells.length !== headers.length || cells.some(spanned)) return incomplete;
      const value = field => cells[names.indexOf(field)].innerText.trim();
      const item = {key: row.getAttribute('data-row-key'), name: value(fields[0])};
      if (kind === 'coupon') item.id = value('优惠券ID');
      if (kind === 'web-tasks') item.state = value('状态');
      if (kind === 'coupon-products') item.price = value('价格');
      rows.push(item);
    }
    return {kind, rows, total: Number(totals[0][1])};
  }

  function readPage() {
    if (!document.body) return {status: 'waiting'};
    if (/(?:^|[\/#])(?:login|passport|security|captcha|auth)(?:[./?#]|$)/i.test(location.pathname + location.hash) ||
        visible(document, 'input[type="password"],input[autocomplete~="one-time-code"],' +
          'input[placeholder*="验证码"],input[name*="captcha" i],img[alt*="验证码"]').length ||
        /请先登录|安全验证|扫码登录|验证码/.test(document.body.innerText)) return {status: 'LOGIN_REQUIRED'};
    if (visible(document, '[role="dialog"],[aria-modal="true"],dialog[open],.klein-modal-mask,.klein-drawer-mask').length)
      return incomplete;
    if (visible(document, '.klein-spin-spinning,[aria-busy="true"]').length) return {status: 'waiting'};
    const titles = visible(document, '#klein-form_title');
    return titles.length ? readDetail(titles) : readList();
  }

  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab || request?.namespace !== 'columbia-review' ||
        !['ping', 'read'].includes(request.action)) return;
    const page = new URL(location.href);
    if (window !== window.top || page.protocol !== 'https:' || page.origin !== 'https://master.weimob.com' ||
        page.username || page.password) return reply(wrong);
    if (request.action === 'ping') return reply({status: 'ready'});
    reply(readPage());
  });
})();
