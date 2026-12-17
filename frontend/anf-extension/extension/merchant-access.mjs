import {readColumbiaList} from './columbia-list.mjs';
import {readMerchantContext} from './merchant-context.mjs';
import {readVisibleMerchant} from './merchant-visible.mjs';

export const channels = [
  ['BAPE 智慧商城', 'bape', 'weisas-admin.baozun.com'],
  ['AAPE 智慧商城', 'aape', 'weisas-admin.baozun.com'],
  ['Rapido 优惠券', 'rapido', 'innoadmin.innourl.cn'],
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

// Never let a page supply an origin, a tab identifier or an executable function.
export async function inspectCurrent(browser, channel, signal) {
  const grant = permission(channel);
  if (signal?.aborted) return {status:'changed'};
  if (!await browser.permissions.request(grant)) return {status:'denied'};
  async function active() {
    const tabs = await browser.tabs.query({active:true,currentWindow:true});
    const tab = tabs[0];
    if (tabs.length !== 1 || !tab?.url || tab.pendingUrl || !Number.isInteger(tab.id) || tab.status !== 'complete') return null;
    const url = new URL(tab.url);
    return url.origin === channel.origin && !url.username && !url.password ? tab : null;
  }
  const tab = await active();
  if (signal?.aborted) return {status:'changed'};
  if (!tab) return {status:'wrong'};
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
    const replies = await browser.scripting.executeScript({
      target:{tabId:tab.id,documentIds:[documentId]},world:'ISOLATED',
      ...(columbia ? {func:readColumbiaList} :
        {func:readVisibleMerchant,args:[channel.brand,channel.origin,result.identity]})
    });
    const latest = await active();
    if (latest?.id !== tab.id || latest.url !== tab.url || replies.length !== 1 ||
        replies[0].frameId !== 0 || replies[0].documentId !== documentId ||
        !await browser.permissions.contains(grant) || signal?.aborted) return {status:'changed'};
    const {status,count,total,kind,low,high,complete} = replies[0].result ?? {};
    if (status==='changed') return {status};
    if (status!=='preview' || !Number.isSafeInteger(count) || count<1) return {status:'incomplete'};
    if (columbia && kind==='web-detail' && complete===false && count===1)
      return {status,kind,count,complete:false};
    if (columbia || kind==='seller-coupons') {
      if (!Number.isSafeInteger(total) || count>total) return {status:'incomplete'};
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
