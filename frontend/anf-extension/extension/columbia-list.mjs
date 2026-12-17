/** Serialized by chrome.scripting. Keep names, identifiers and copy in the page. */
export function readColumbiaList() {
  const wrong = {status:'wrong'};
  const incomplete = {status:'incomplete'};
  if (window !== window.top || location.origin !== 'https://master.weimob.com' ||
      location.username || location.password || !document.body || document.visibilityState !== 'visible' ||
      /(?:^|\/)(?:login|passport|security|captcha|auth)(?:[./?#]|$)/i.test(location.pathname + location.hash)) return wrong;
  const visible = node => !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    node.checkVisibility({checkOpacity:true, checkVisibilityCSS:true});
  const list = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  if (list(document, 'input[type="password"],input[autocomplete="one-time-code"]').length ||
      /请先登录|安全验证|扫码登录/.test(document.body.innerText)) return wrong;
  if (list(document, '.klein-spin-spinning,[aria-busy="true"],[role="dialog"],[aria-modal="true"],dialog[open],.klein-modal-mask,.klein-drawer-mask').length)
    return incomplete;

  const titles = list(document,'#klein-form_title');
  if (titles.length) {
    const query = new window.URLSearchParams(location.search);
    const editors = list(document,'#klein-form_chatMsg [contenteditable]');
    const hasTime = placeholder => {
      const fields=list(document,'#klein-form_taskTime input[placeholder="'+placeholder+'"]');
      return fields.length===1 && fields[0].value.trim();
    };
    if (query.getAll('preview').length!==1 || query.get('preview')!=='true' ||
        query.getAll('id').length!==1 || !query.get('id')?.trim()) return wrong;
    if (titles.length!==1 || !titles[0].value?.trim() || editors.length!==1 ||
        !editors[0].innerText.trim() || editors[0].querySelector('img,svg,video,audio,[contenteditable="false"]') ||
        !hasTime('开始时间') || !hasTime('结束时间')) return incomplete;
    return {status:'preview',kind:'web-detail',count:1,complete:false};
  }

  const layouts = [
    {kind:'coupon', fields:['优惠券名称','优惠券ID','操作']},
    {kind:'web-tasks', fields:['任务名称','状态','操作']},
    {kind:'coupon-products', fields:['已选商品','价格']}
  ];
  const tables = list(document, 'table').map(table => {
    const headers = list(table, ':scope > thead > tr > th');
    return {table, headers, names:headers.map(cell => cell.innerText.replace(/\s+/gu,''))};
  }).flatMap(table=>layouts.filter(layout=>layout.fields.every(name=>table.names.includes(name)))
    .map(layout=>({...table,...layout})));
  if (!tables.length) return wrong;
  if (tables.length !== 1) return incomplete;
  const [{table, headers, names, fields, kind}] = tables;
  const spanned = cell => cell.colSpan !== 1 || cell.rowSpan !== 1;
  if (list(table, ':scope > thead > tr').length !== 1 || headers.some(spanned) ||
      fields.some(field => names.filter(name => name === field).length !== 1)) return incomplete;
  const wrapper = table.closest('.klein-table-wrapper') || table.closest('.klein-table');
  if (!wrapper || list(wrapper, 'table').length !== 1) return incomplete;
  const pagers = list(wrapper, 'ul.klein-pagination');
  if (pagers.length !== 1 || pagers[0].closest('table') ||
      pagers[0].closest('.klein-table-wrapper') !== table.closest('.klein-table-wrapper')) return incomplete;
  const totals = [...pagers[0].innerText.matchAll(/共\s*(\d+)\s*条/gu)];
  if (totals.length !== 1) return incomplete;
  const total = Number(totals[0][1]);
  const rows = list(table, ':scope > tbody > tr');
  if (!Number.isSafeInteger(total) || !rows.length || rows.length > total) return incomplete;
  if (kind==='coupon-products') {
    const field=table.closest('.klein-form-item');
    if (!field || list(field,'label').filter(e=>e.innerText.trim()==='适用商品').length!==1) return incomplete;
    const modes=list(field,'label.klein-radio-wrapper').filter(el=>el.querySelector('input[type=radio]')?.checked);
    if (modes.length!==1 || modes[0].innerText.trim()!=='指定商品') return incomplete;
  }
  const seen = new Set();
  for (const row of rows) {
    const cells = list(row, ':scope > td');
    if (cells.length !== headers.length || cells.some(spanned)) return incomplete;
    const key = row.getAttribute('data-row-key');
    const value = title => cells[names.indexOf(title)].innerText.trim();
    const name = value(fields[0]);
    if (!name.replace(/[\s\p{Cf}]/gu, '')) return incomplete;
    if (kind==='web-tasks') {
      if (value('状态')!=='生效中' || seen.has(name)) return incomplete;
      seen.add(name);
      continue;
    }
    const id = kind==='coupon' ? value('优惠券ID') : key;
    if (!/^\d+$/.test(id) || id !== key || seen.has(id)) return incomplete;
    seen.add(id);
  }
  const summary={status:'preview',count:seen.size,total};
  return kind==='coupon' ? summary : {...summary,kind,complete:false};
}
