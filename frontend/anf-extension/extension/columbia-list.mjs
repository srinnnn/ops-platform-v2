/** Serialized by chrome.scripting. Keep names, identifiers and copy in the page. */
export function readColumbiaList(step) {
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
  if (list(document, '[role="dialog"],[aria-modal="true"],dialog[open],.klein-modal-mask,.klein-drawer-mask').length)
    return incomplete;
  if (list(document,'.klein-spin-spinning,[aria-busy="true"]').length)
    return step?.action==='read' ? {status:'waiting'} : incomplete;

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
  const seen = new Set(), rowIds = new Set();
  for (const row of rows) {
    const cells = list(row, ':scope > td');
    if (cells.length !== headers.length || cells.some(spanned)) return incomplete;
    const key = row.getAttribute('data-row-key');
    const value = title => cells[names.indexOf(title)].innerText.trim();
    const name = value(fields[0]);
    if (!name.replace(/[\s\p{Cf}]/gu, '')) return incomplete;
    if (kind==='web-tasks') {
      if (value('状态')!=='生效中' || seen.has(name)) return incomplete;
      if (key!==null) {
        if (!key.trim() || rowIds.has(key.trim())) return incomplete;
        rowIds.add(key.trim());
      }
      seen.add(name);
      continue;
    }
    const id = kind==='coupon' ? value('优惠券ID') : key;
    if (!/^\d+$/.test(id) || id !== key || seen.has(id)) return incomplete;
    seen.add(id);
  }
  const summary={status:'preview',count:seen.size,total};
  if (kind!=='coupon') Object.assign(summary,{kind,complete:false});
  if (!step) return summary;
  const unsupported = step.action==='prepare' ? summary : incomplete;
  if (kind==='web-tasks' && rowIds.size!==rows.length) return unsupported;
  const [pager] = pagers;
  const active = list(pager,'li[class*="item-active"]');
  const pages = list(pager,'li[title]').map(item=>item.title).filter(title=>/^[1-9]\d*$/.test(title)).map(Number);
  const current = Number(active[0]?.innerText.trim());
  const controls = list(pager,'li[title="下一页"]');
  if (active.length!==1 || !Number.isSafeInteger(current) || !pages.includes(current) ||
      active[0].title!==String(current) || controls.length!==1 || pages.length!==new Set(pages).size)
    return unsupported;
  const [next] = controls;
  const buttons = next.querySelectorAll('button');
  const button = buttons[0];
  if (next.closest('a,[onclick]') || next.querySelector('a,input,select,[formaction],[form],[onclick]') ||
      buttons.length>1 || !['','下一页'].includes(next.innerText.trim()) ||
      !['','下一页','next page'].includes((next.getAttribute('aria-label')||'').toLowerCase()) ||
      (button && (!visible(button) || ((button.hasAttribute('type') || button.form) && button.type!=='button') ||
        (button.title && button.title!=='下一页') ||
        !['','下一页','next page'].includes((button.getAttribute('aria-label')||'').toLowerCase())))) return unsupported;
  const disabled = next.getAttribute('aria-disabled')==='true' || button?.getAttribute('aria-disabled')==='true' ||
    next.className.includes('pagination-disabled') || !!button?.disabled;
  const filters = list(document,'input[placeholder="请输入"],input[placeholder="输入任务名称"],'+
      'input[aria-label="输入任务名称"],input[type=search],input#Form_name')
    .filter(el=>['text','search'].includes(el.type) && !el.closest('ul.klein-pagination,table'))
    .map(el=>[el.name,el.value]);
  const tabs = list(document,'[role="tab"][aria-selected="true"]').map(el=>el.innerText.trim());
  if (kind==='web-tasks' && tabs.length && !tabs.includes('生效中')) return unsupported;
  return document[Symbol.for('merchant.list.preview')]?.(step,{
    summary, keys:[...seen], rowIds:[...rowIds], current, last:Math.max(...pages), more:!disabled, next,
    context:JSON.stringify([kind,names,document.title,filters,tabs]),
    signature:JSON.stringify(rows.map(row=>[row.getAttribute('data-row-key'),row.innerText]))
  }) ?? incomplete;
}
