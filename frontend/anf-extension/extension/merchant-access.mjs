import {readColumbiaList} from './columbia-list.mjs';
import {readMerchantContext} from './merchant-context.mjs';
import {readVisibleMerchant} from './merchant-visible.mjs';

export const channels = [
  ['BAPE 智慧商城', 'bape', 'weisas-admin.baozun.com'],
  ['AAPE 智慧商城', 'aape', 'weisas-admin.baozun.com'],
  ['RAPIDO 常规促销与优惠券', 'rapido', 'innoadmin.innourl.cn'],
  ['Columbia 微盟', 'columbia', 'master.weimob.com'],
  ['Rituals 小程序', 'rituals', 'weisas-admin.baozun.com'],
  ['Rituals 微信小店', 'rituals', 'store.weixin.qq.com'],
  ['碧柔 千牛', 'biore', 'qn.taobao.com'],
  ['碧柔 OMS', 'biore', 'oms4.baozun.com'],
  ['雀巢 千牛工作台', 'nespresso', 'work.taobao.com'],
  ['雀巢 卖家中心', 'nespresso', 'myseller.taobao.com']
].map(([label,brand,host])=>Object.freeze({label,brand,host,origin:'https://'+host}));

export function permission(channel) {
  if (!channels.includes(channel)) throw Error('Unexpected channel');
  return {permissions:['scripting'], origins:[channel.origin+'/*']};
}

// Tab metadata is available only for sites already granted. This is a suggestion,
// never evidence of the current shop or consent to inspect the page.
export function suggestChannel(tabs) {
  const tab=tabs?.[0];
  if (tabs?.length!==1 || !tab?.active || tab.status!=='complete' || tab.pendingUrl || !tab.url) return;
  let url;
  try { url=new URL(tab.url); } catch { return; }
  if (url.username || url.password) return;
  const candidates=channels.filter(c=>c.origin===url.origin);
  if (candidates.length===1) return candidates[0];
  if (!candidates.length || !tab.title?.endsWith('-智慧商城')) return;
  const matches=candidates.filter(c=>new RegExp('(?:^|[^a-z])'+c.brand+'(?:[^a-z]|$)','i').test(tab.title));
  if (matches.length===1) return matches[0];
}

// The two DOM readers share a short-lived cursor in the isolated document.
// Names, IDs and query values never leave that document.
function prepareList(id) {
  const slot = Symbol.for('merchant.list.preview');
  const seen = new Set(), seenRows = new Set();
  const url = location.href;
  // These local signals only detect changes. They do not identify an authorized shop.
  function pageContext() {
    const banners = 'header,[role="banner"]';
    const markers = [...document.querySelectorAll(banners+
      ',[data-current-shop],[data-current-shop-id],[data-shop-id],[data-operator-id]')]
      .filter(node => !node.closest('[hidden],[inert],[aria-hidden="true"],table,[role="listbox"],[role="menu"]') &&
        node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
    const shops = new Set(), actors = new Set();
    for (const {dataset} of markers) {
      if (dataset.currentShopId!==undefined) shops.add(dataset.currentShopId);
      if (dataset.shopId!==undefined) shops.add(dataset.shopId);
      if (dataset.operatorId!==undefined) actors.add(dataset.operatorId);
    }
    if (shops.size>1 || actors.size>1 || [...shops,...actors].some(id=>!id.trim())) return null;
    return markers.map(node=>[
      node.matches(banners) ? node.innerText.replace(/\s+/gu,' ').trim() : null,
      node.dataset.currentShop, node.dataset.currentShopId, node.dataset.shopId, node.dataset.operatorId
    ]);
  }
  let timer, scope, pending, previous, size, total, page = 1;
  const clear = () => {
    window.clearTimeout(timer);
    if (document[slot] === check) delete document[slot];
  };
  const expire = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(clear, 60000);
  };
  function check(step, data) {
    if (step.id !== id || step.page !== page || location.href !== url) return {status:'changed'};
    const {summary, keys, rowIds=[], current, last, more, next, signature} = data;
    const markers = pageContext();
    const context = JSON.stringify([data.context,markers,rowIds.length>0]);
    const reject = () => {
      clear();
      return step.action === 'prepare' ? summary : {status:'incomplete'};
    };
    if (step.action === 'prepare') {
      if (scope !== undefined || current !== 1 || !more) return reject();
      scope = context;
      size = keys.length;
      total = summary.total;
    }
    if (!markers || context !== scope || summary.total !== total || (last !== undefined && last !== Math.ceil(total / size)))
      return reject();
    const snapshot = JSON.stringify([signature, rowIds, current, more]);
    if (step.action === 'read' && previous === snapshot && current === page - 1) return {status:'waiting'};
    if (current !== page || keys.length !== Math.min(size, total - seen.size) ||
        (rowIds.length && rowIds.length!==keys.length) || rowIds.some(key=>seenRows.has(key)) ||
        more !== (seen.size + keys.length < total) || keys.some(key => seen.has(key))) return reject();
    if (step.action === 'prepare' || step.action === 'read') {
      if (pending !== undefined && pending !== snapshot) return reject();
      pending = snapshot;
      expire();
      return {...summary,canPage:true,page,more};
    }
    if (step.action !== 'confirm' || pending !== snapshot) return reject();
    for (const key of keys) seen.add(key);
    for (const key of rowIds) seenRows.add(key);
    if (!more) {
      clear();
      return {status:'end',count:seen.size};
    }
    previous = snapshot;
    pending = undefined;
    page++;
    expire();
    next.click();
    return {status:'advanced'};
  }
  document[slot] = check;
  expire();
}

const pause = () => new Promise(resolve => setTimeout(resolve, 160));
async function previewList(read, first, signal) {
  for (let page = 1; page <= first.total; page++) {
    const until = Date.now() + 15000;
    let result;
    do {
      signal.throwIfAborted();
      result = await read('read',page,signal);
      if (result.status !== 'waiting') break;
      await pause();
    } while (Date.now() < until);
    if (result.status !== 'preview' || result.page !== page || result.total !== first.total ||
        result.kind !== first.kind || typeof result.more !== 'boolean') throw Error();
    await pause();
    signal.throwIfAborted();
    const check = await read('confirm',page,signal);
    if (!result.more && check.status === 'end' && check.count === first.total)
      return {kind:first.kind ?? 'coupon',count:check.count,pages:page,complete:false};
    if (!result.more || check.status !== 'advanced') throw Error();
    await pause();
  }
  throw Error();
}

// Never let a page supply an origin, a tab identifier or an executable function.
export async function inspectCurrent(browser, channel, signal, offerPreview) {
  const grant = permission(channel);
  if (signal?.aborted) return {status:'changed'};
  if (!await browser.permissions.request(grant)) return {status:'denied'};
  async function active() {
    const tabs = await browser.tabs.query({active:true,currentWindow:true});
    const tab = tabs[0];
    if (tabs.length !== 1 || !tab?.url || tab.active===false || tab.pendingUrl || !Number.isInteger(tab.id) || tab.status !== 'complete') return null;
    const url = new URL(tab.url);
    return url.origin === channel.origin && !url.username && !url.password ? tab : null;
  }
  const tab = await active();
  if (signal?.aborted) return {status:'changed'};
  if (!tab) return {status:'wrong'};
  if (offerPreview && (!await browser.permissions.contains(grant) || signal?.aborted)) return {status:'changed'};
  const frames = await browser.scripting.executeScript({
    target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:readMerchantContext,args:[channel.brand,channel.origin]
  });
  const current = await active();
  if (current?.id !== tab.id || current.url !== tab.url || frames.length !== 1 ||
      frames[0].frameId !== 0 || !await browser.permissions.contains(grant) || signal?.aborted) return {status:'changed'};
  const result = frames[0].result;
  const columbia = channel.brand==='columbia' && result?.status==='page';
  const merchant = ['biore','nespresso'].includes(channel.brand) && result?.status==='identified';
  if (columbia || merchant) {
    const documentId = frames[0].documentId;
    if (!documentId) return {status:'changed'};
    const id = offerPreview && (columbia || channel.host==='qn.taobao.com') ? crypto.randomUUID() : null;
    async function valid(run) {
      if (signal?.aborted || run?.aborted) return false;
      const current = await active();
      return current?.id === tab.id && current.url === tab.url &&
        await browser.permissions.contains(grant) && !signal?.aborted && !run?.aborted;
    }
    async function inject(func, args, run) {
      if (!await valid(run) || signal?.aborted || run?.aborted) return {status:'changed'};
      const frames = await browser.scripting.executeScript({
        target:{tabId:tab.id,documentIds:[documentId]},world:'ISOLATED',func,args
      });
      if (frames.length!==1 || frames[0].frameId!==0 || frames[0].documentId!==documentId ||
          !await valid(run)) return {status:'changed'};
      return frames[0].result ?? {};
    }
    const read = (action,page,run) => {
      const args = columbia ? [] : [channel.brand,channel.origin,result.identity];
      if (id) args.push({id,action,page});
      return inject(columbia ? readColumbiaList : readVisibleMerchant,args,run);
    };
    if (id && (await inject(prepareList,[id])).status==='changed') return {status:'changed'};
    const first = await read('prepare',1);
    const {status,count,total,kind,low,high,complete} = first;
    if (status==='changed') return {status};
    if (status!=='preview' || !Number.isSafeInteger(count) || count<1) return {status:'incomplete'};
    if (columbia && kind==='web-detail' && complete===false && count===1)
      return {status,kind,count,complete:false};
    if (columbia || kind==='seller-coupons') {
      if (!Number.isSafeInteger(total) || count>total) return {status:'incomplete'};
      if (id && first.canPage===true && first.page===1 && first.more===true && count<total &&
          (columbia ? [undefined,'web-tasks','coupon-products'].includes(kind) : kind==='seller-coupons'))
        offerPreview(run => previewList(read,first,run));
      if (columbia && kind===undefined) return {status,count,total};
      if (complete===false && (columbia ? ['web-tasks','coupon-products'].includes(kind) :
          channel.host==='qn.taobao.com')) return {status,count,total,kind,complete:false};
    } else if (complete===false) {
      if (channel.host==='oms4.baozun.com' && kind==='oms-references' ||
          channel.brand==='nespresso' && kind==='live-entries') return {status,kind,count,complete:false};
      if (channel.brand==='nespresso' && kind==='flash-prices' &&
          [low,high].every(s=>typeof s==='string' && /^\d{1,10}(?:\.\d{1,2})?$/.test(s)) &&
          Number(low)<=Number(high)) return {status,kind,count,low,high,complete:false};
    }
    return {status:'incomplete'};
  }
  if (result?.status === 'identified' && typeof result.identity === 'string' &&
      result.identity.trim() && result.identity.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(result.identity))
    return {status:'identified',identity:result.identity};
  return {status:result?.status === 'page' ? 'page' : 'wrong'};
}
