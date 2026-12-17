import {readMerchantContext} from './merchant-context.mjs';

const ORIGIN = 'https://weisas-admin.baozun.com';
const PRICE = ORIGIN + '/newframe/#/commodity/price';
const GRANT = {permissions: ['scripting'], origins: [ORIGIN + '/*']};
const BAPE = 'b3fcfcc319ba669fae2a92780cc62601';
// AAPE registration is deployment-specific, with the exclusions in p4/aape_scope.py.
const OTHER_BRANDS = new Set([BAPE, 'f394db42f21dc0b14546113c6bad3224', 'e4df136a99874a164cf5910e8f8921c9',
  'ac21743329a6a4f80f7be4438c19c5ef', '6fda585d42e1e842fcdc26a34888c3be',
  '842552234f8c9496f6c55ba2359ae221', '44fb5b8cf9f4700a8ca57bd06605377e']);

function fail(reason) {
  const code = 'WEISAS_' + reason;
  throw Object.assign(new Error(code), {code, closed: reason !== 'CLOSE'});
}

// Serialized into the isolated world. A click is only allowed after the caller
// has checked the very same page, including all SKU identities and amounts.
function readPricePage(url, name, shopId, page, preview, brand, approved) {
  if (preview && document.visibilityState !== 'visible') return {error: 'PAGE'};
  const visible = node => !node.closest('[hidden],[aria-hidden="true"],[inert]') &&
    node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const one = (root, selector) => {
    const nodes = all(root, selector);
    return nodes.length === 1 ? nodes[0] : null;
  };
  const text = node => node.innerText.trim();
  const header = one(document, 'header');
  const heading = ' ' + header?.innerText.replace(/\s+/gu, ' ') + ' ';
  const options = 'nav,menu,ul,ol,table,input,select,textarea,[role="menu"],[role="menuitem"],' +
    '[role="listbox"],[role="option"],[role="alert"],[role="status"]';
  if (location.href !== url || document.title !== name + '-智慧商城' || !header ||
      heading.split('智慧商城').length !== 2 || !heading.includes(' ' + name + ' 智慧商城 ') ||
      all(header, options).some(node => node.innerText.includes('智慧商城')) ||
      all(document, 'input[type="password"],input[autocomplete="one-time-code"]').length ||
      /(?:^|\s)(?:欢迎登录|安全验证)(?:\s|$)/.test(document.body.innerText)) return {error: 'IDENTITY'};
  const markers = all(document, 'header[data-shop-id],header [data-shop-id],body[data-shop-id],[data-current-shop-id]');
  if (markers.some(node => node.closest(options) || (node !== document.body && !header.contains(node))))
    return {error: 'IDENTITY'};
  const shops = new Set(markers.flatMap(node => [node.dataset.currentShopId, node.dataset.shopId]
    .filter(value => value !== undefined)));
  const [observed] = shops;
  if ((!preview || shops.size) && (shops.size !== 1 || !/^[1-9]\d{0,29}$/.test(observed) ||
      (shopId ? observed !== shopId : observed === '22')))
    return {error: 'IDENTITY'};
  const actors = all(document, 'header[data-operator-id],header [data-operator-id]');
  const operator = actors[0]?.dataset.operatorId ?? null;
  if (actors.length && (actors.length !== 1 || actors[0].closest(options) || !/^[1-9]\d{0,29}$/.test(operator)))
    return {error: 'IDENTITY'};

  const main = one(document, 'main');
  if (!main || all(main, '.ant-spin-spinning,[aria-busy="true"]').length) return {waiting: true};
  const form = one(main, 'form');
  const fields = ['skuCode', 'skuId', 'skuStatus', 'itemCode', 'itemId', 'itemName', 'type'];
  const inputs = [...(form?.querySelectorAll('input,select,textarea') || [])];
  if (inputs.length !== fields.length || inputs.some(node => node.tagName !== 'INPUT' || node.value) ||
      fields.some(id => inputs.filter(node => node.id === id).length !== 1)) return {error: 'FILTERS'};
  const selected = id => form.querySelector('#' + id).closest('.ant-form-item')?.querySelectorAll('.ant-select-selection-item');
  const types = selected('type');
  if (selected('skuStatus')?.length !== 0 || types?.length !== 1 || !visible(types[0]) || text(types[0]) !== '全部')
    return {error: 'FILTERS'};

  const pager = one(main, '.ant-pagination');
  const active = pager && one(pager, '.ant-pagination-item-active');
  const totalText = pager && one(pager, '.ant-pagination-total-text');
  const next = pager && one(pager, '.ant-pagination-next');
  const count = totalText && text(totalText).match(/^共\s*([1-9]\d{0,6})\s*条(?:数据)?$/u);
  if (!active || !next || !count || Number(count[1]) > 2000000) return {error: 'PAGINATION'};
  if (page > 1 && !approved && text(active) === String(page - 1)) return {waiting: true};
  if (text(active) !== String(page)) return {error: 'PAGINATION'};
  const more = !next.classList.contains('ant-pagination-disabled') && next.getAttribute('aria-disabled') !== 'true';

  const table = one(main, 'table');
  if (!table || table.tHead?.rows.length !== 1 || table.tBodies.length !== 1) return {error: 'INCOMPLETE'};
  const headings = [...table.tHead.rows[0].cells];
  const simple = cell => visible(cell) && cell.colSpan === 1 && cell.rowSpan === 1;
  if (!headings.every(cell => cell.tagName === 'TH' && simple(cell))) return {error: 'INCOMPLETE'};
  const labels = headings.map(cell => text(cell).replace(/\s+/gu, '').replace(/^销售价[（(]元[）)]$/u, '销售价'));
  const columns = ['商品编码', '商品ID', 'SKU编码', 'SKUID', '销售价'];
  if (!columns.every(key => labels.filter(value => value === key).length === 1)) return {error: 'INCOMPLETE'};
  const indexes = columns.map(key => labels.indexOf(key));
  const records = [];
  for (const row of table.tBodies[0].rows) {
    if (row.matches('.ant-table-measure-row[aria-hidden="true"]')) continue;
    if (!visible(row) || row.cells.length !== headings.length || ![...row.cells].every(simple))
      return {error: 'INCOMPLETE'};
    const cells = indexes.map(index => row.cells[index]);
    if (cells.some(cell => cell.querySelector('input,textarea,select,[contenteditable]'))) return {error: 'INCOMPLETE'};
    const [item_code, item_id, sku_code, sku_id, amount] = cells.map(text);
    const sale_price = amount.replace(/^[￥¥]\s*/u, '');
    // Rituals also uses standalone numeric style codes in its mini-program catalogue.
    if (![item_code, sku_code].every(code => /^[A-Za-z0-9_-]{1,128}$/.test(code)) ||
        !(sku_code.startsWith(item_code) || (brand === 'rituals' && /^\d{6,12}$/.test(sku_code))) ||
        ![item_id, sku_id].every(id => /^[1-9]\d{0,63}$/.test(id)) ||
        !/^(?:0|[1-9]\d{0,12})(?:\.\d{1,2})?$/.test(sale_price)) return {error: 'INCOMPLETE'};
    records.push({item_code, item_id, sku_code, sku_id, sale_price});
  }
  if (!records.length) return {error: 'INCOMPLETE'};
  const result = {total: Number(count[1]), records, more, observed: observed ?? null, operator};
  if (!approved) return result;
  if (result.observed !== approved.observed || result.operator !== approved.operator) return {error: 'IDENTITY'};
  if (result.total !== approved.total || result.more !== approved.more || records.length !== approved.records.length ||
      records.some((row, index) => Object.keys(row).some(key => row[key] !== approved.records[index][key])))
    return {error: 'PAGINATION'};
  if (more) {
    const button = one(next, 'button');
    if (!button || button.type !== 'button' || button.disabled || button.closest('form,a,[aria-disabled="true"]') ||
        next.querySelector('a,input,[formaction],[form]') || next.querySelectorAll('button').length !== 1 ||
        next.title !== '下一页' || !['', '下一页'].includes(text(next)) ||
        !['', '下一页', 'next page'].includes((button.getAttribute('aria-label') || '').toLowerCase()) ||
        (button.title && button.title !== '下一页')) return {error: 'PAGINATION'};
    button.click();
  }
  return {confirmed: true};
}

function guard(browser, checkpoint, signal, scope, context) {
  const sameTask = () => !scope || Object.entries(scope).every(([key,value]) => context[key] === value);
  return async () => {
    if (signal?.aborted) fail('ABORTED');
    if (!sameTask()) fail('CHECKPOINT');
    let active;
    try { active = await checkpoint?.(scope); } catch { fail(signal?.aborted ? 'ABORTED' : 'CHECKPOINT'); }
    if (signal?.aborted) fail('ABORTED');
    if (scope ? active !== true : active === false) fail('CHECKPOINT');
    let allowed;
    try { allowed = await browser.permissions.contains(GRANT); } catch {}
    if (!allowed) fail('PERMISSION');
    if (signal?.aborted) fail('ABORTED');
    if (!sameTask()) fail('CHECKPOINT');
  };
}

const pause = () => new Promise(resolve => setTimeout(resolve, 150));
async function scan(browser, brand, verify, storeName, tabId, shopId) {
  const preview = tabId === undefined;
  let documentId;
  async function checkTab() {
    const tabs = preview ? await browser.tabs.query({active: true, currentWindow: true}) : [await browser.tabs.get(tabId)];
    const [tab] = tabs;
    if (tabs.length !== 1 || !Number.isInteger(tab?.id) || tab.id < 0 || tab.active !== preview ||
        (tabId !== undefined && tab.id !== tabId) || tab.url !== PRICE || tab.pendingUrl || tab.status !== 'complete')
      fail('PAGE');
    tabId = tab.id;
  }
  async function inject(func, args) {
    await verify();
    await checkTab();
    const frames = await browser.scripting.executeScript({
      target: documentId ? {tabId, documentIds: [documentId]} : {tabId, frameIds: [0]},
      world: 'ISOLATED', func, args
    });
    await checkTab();
    const [frame] = frames;
    if (frames.length !== 1 || frame?.frameId !== 0 || !frame.result || !frame.documentId ||
        (documentId && frame.documentId !== documentId)) fail('PAGE');
    documentId = frame.documentId;
    return frame.result;
  }

  let identity;
  const deadline = Date.now() + 25000;
  do {
    if (!preview) {
      const tab = await browser.tabs.get(tabId);
      if (tab?.id !== tabId || tab.active) fail('PAGE');
      if (tab.status !== 'complete' || tab.pendingUrl || tab.url === 'about:blank') {
        await verify();
        await pause();
        continue;
      }
    }
    identity = await inject(readMerchantContext, [brand, ORIGIN]);
    if (identity.status !== 'page' || preview) break;
    await pause();
  } while (Date.now() < deadline);
  if (identity?.status !== 'identified' || !identity.identity || (storeName !== undefined && identity.identity !== storeName))
    fail('IDENTITY');
  const store_name = identity.identity;
  const products = new Map(), owners = new Map(), skus = new Set(), ids = new Set();
  const records = [];
  let total, observed, operator, pageSize;
  for (let page = 1; ; page++) {
    const args = [PRICE, store_name, brand === 'bape' ? '22' : shopId ?? null, page, preview, brand];
    const until = Date.now() + 15000;
    let current;
    do {
      current = await inject(readPricePage, [...args, null]);
      if (!current.waiting) break;
      await pause();
    } while (Date.now() < until);
    if (current.error) fail(current.error);
    if (current.waiting) fail('PAGINATION');
    if (page === 1) {
      total = current.total;
      observed = current.observed;
      operator = current.operator;
      pageSize = current.records.length;
    }
    if (current.observed !== observed || current.operator !== operator) fail('IDENTITY');
    if (total !== current.total || current.records.length !== Math.min(pageSize, total - records.length) ||
        current.more !== (records.length + current.records.length < total)) fail('PAGINATION');
    for (const record of current.records) {
      const {item_code, item_id, sku_code, sku_id} = record;
      if ((products.has(item_code) && products.get(item_code) !== item_id) ||
          (owners.has(item_id) && owners.get(item_id) !== item_code) || skus.has(sku_code) || ids.has(sku_id))
        fail('INCOMPLETE');
      products.set(item_code, item_id);
      owners.set(item_id, item_code);
      skus.add(sku_code);
      ids.add(sku_id);
      records.push(record);
    }
    await pause();
    const recheck = await inject(readPricePage, [...args, current]);
    if (!recheck.confirmed) fail(recheck.error || 'PAGINATION');
    if (!current.more) break;
    await pause();
  }
  await verify();
  return {store_name, total, records};
}

export async function inspectWeisasPrices({browser, brand, signal, storeName, checkpoint}) {
  if (!['bape', 'aape', 'rituals'].includes(brand)) fail('SCOPE');
  try {
    return await scan(browser, brand, guard(browser, checkpoint, signal), storeName);
  } catch (error) {
    if (error?.code?.startsWith?.('WEISAS_')) throw error;
    fail('PAGE');
  }
}

export function validatePriceContext(context) {
  const tool = context?.tool;
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (!['bape', 'aape'].includes(tool) || context.brand !== tool.toUpperCase() ||
      context.application_id !== 'p4-' + tool + '-price-verification' || context.operation !== 'price_review' ||
      !validId(context.task_id) || context.task_id.length > 100 || !validId(context.execution_id) ||
      typeof context.employee_id !== 'string' || !context.employee_id.trim() ||
      typeof context.standard_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(context.standard_sha256) ||
      typeof context.store_name !== 'string' || !context.store_name || context.store_name !== context.store_name.trim() ||
      /[\p{Cc}\p{Cf}]/u.test(context.store_name) ||
      (tool === 'bape' ? context.brand_id !== BAPE || context.shop_id !== '22' :
        typeof context.brand_id !== 'string' || !/^[a-f0-9]{32}$/.test(context.brand_id) || OTHER_BRANDS.has(context.brand_id) ||
        typeof context.shop_id !== 'string' || !/^[1-9]\d{0,29}$/.test(context.shop_id) || context.shop_id === '22'))
    fail('SCOPE');
  const {task_id, execution_id, brand, shop_id, employee_id, store_name, standard_sha256, brand_id,
    application_id, operation} = context;
  return Object.freeze({task_id, execution_id, brand, shop_id, employee_id, store_name, standard_sha256,
    brand_id, application_id, tool, operation});
}

// A DOM snapshot has no export task, archive or stop proof. Never manufacture
// those identifiers or treat a preview as an accepted task.
export async function collectWeisasPrice({browser, context, checkpoint, signal}) {
  if (typeof checkpoint !== 'function') fail('SCOPE');
  const scope = validatePriceContext(context);
  const {tool, store_name, shop_id} = scope;
  const verify = guard(browser, checkpoint, signal, scope, context);
  await verify();
  let id;
  try { id = (await browser.tabs.create({url: PRICE, active: false})).id; } catch { fail('CLOSE'); }
  if (!Number.isInteger(id) || id < 0) fail('CLOSE');
  let prices;
  try {
    prices = await scan(browser, tool, verify, store_name, id, shop_id);
  } catch (error) {
    if (error?.code?.startsWith?.('WEISAS_')) throw error;
    fail('PAGE');
  } finally {
    try { await browser.tabs.remove(id); } catch {}
    let remaining;
    try { remaining = await browser.tabs.query({}); } catch {}
    if (!Array.isArray(remaining) || remaining.some(tab => !Number.isInteger(tab?.id) || tab.id === id)) fail('CLOSE');
  }
  await verify();
  return {packet: {...scope, collection_complete: true, ...prices}, closed: true};
}
