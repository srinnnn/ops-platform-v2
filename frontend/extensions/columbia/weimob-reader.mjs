export const WEIMOB_ORIGIN = 'https://master.weimob.com';
export const SUPPORTED_LAYOUTS = Object.freeze(['coupon', 'web-tasks', 'coupon-products', 'web-detail']);

export function isWeimobPage(url) {
  try {
    const page = new URL(url);
    return page.protocol === 'https:' && page.origin === WEIMOB_ORIGIN && !page.username && !page.password;
  } catch {
    return false;
  }
}

const text = value => typeof value === 'string' && /[^\s\p{Cf}]/u.test(value);

// Only return fields belonging to the recognized layout. A bad row invalidates the page.
export function readWeimobPage(page) {
  const incomplete = {status: 'incomplete'};
  if (['WRONG_PAGE', 'LOGIN_REQUIRED', 'waiting', 'incomplete'].includes(page?.status)) {
    return {status: page.status};
  }
  if (!SUPPORTED_LAYOUTS.includes(page?.kind)) return incomplete;
  const {kind, rows, total} = page;
  const preview = {status: 'preview', kind, complete: false};
  if (kind === 'web-detail') {
    const {id, title, message, startTime, endTime} = page.detail ?? {};
    const detail = {id, title, message, startTime, endTime};
    if (!Object.values(detail).every(text)) return incomplete;
    return {...preview, count: 1, detail};
  }
  if (!Number.isSafeInteger(total) || !Array.isArray(rows) || !rows.length || rows.length > total) {
    return incomplete;
  }
  const items = [];
  const ids = new Set();
  const tasks = new Set();
  for (const row of rows) {
    const {key, name, state, id, price} = row ?? {};
    if (!text(name)) return incomplete;
    if (key !== null) {
      if (!text(key) || ids.has(key.trim())) return incomplete;
      ids.add(key.trim());
    }
    if (kind === 'web-tasks') {
      if (state !== '生效中' || tasks.has(name)) return incomplete;
      tasks.add(name);
      items.push({id: key, name, state});
    } else {
      if (key === null || !/^\d+$/.test(key)) return incomplete;
      if (kind === 'coupon') {
        if (key !== id) return incomplete;
        items.push({id, name});
      } else {
        if (!text(price) || !/\d/.test(price)) return incomplete;
        items.push({id: key, name, price});
      }
    }
  }
  return {...preview, count: items.length, total, rows: items};
}
