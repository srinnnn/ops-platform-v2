/** Serialized by chrome.scripting. Only return counts for the visible coupon list. */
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

  const fields = ['优惠券名称','优惠券ID','操作'];
  const tables = list(document, 'table').map(table => {
    const headers = list(table, ':scope > thead > tr > th');
    return {table, headers, names:headers.map(cell => cell.innerText.replace(/\s+/gu,''))};
  }).filter(({names}) => fields.every(name => names.includes(name)));
  if (!tables.length) return wrong;
  if (tables.length !== 1) return incomplete;
  const [{table, headers, names}] = tables;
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
  const seen = new Set();
  for (const row of rows) {
    const cells = list(row, ':scope > td');
    if (cells.length !== headers.length || cells.some(spanned)) return incomplete;
    const key = row.getAttribute('data-row-key');
    const name = cells[names.indexOf('优惠券名称')].innerText.trim();
    const id = cells[names.indexOf('优惠券ID')].innerText.trim();
    if (!/^\d+$/.test(id) || id !== key || seen.has(id) || !name.replace(/[\s\p{Cf}]/gu, '')) return incomplete;
    seen.add(id);
  }
  return {status:'preview',count:seen.size,total};
}
