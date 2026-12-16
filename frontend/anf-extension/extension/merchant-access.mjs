import {readMerchantContext} from './merchant-context.mjs';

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

// Never let a page supply an origin, a tab identifier or an executable function.
export async function inspectCurrent(browser, channel) {
  const grant = permission(channel);
  if (!await browser.permissions.request(grant)) return {status:'denied'};
  async function active() {
    const tabs = await browser.tabs.query({active:true,currentWindow:true});
    const tab = tabs[0];
    if (tabs.length !== 1 || !tab?.url || !Number.isInteger(tab.id) || tab.status !== 'complete') return null;
    const url = new URL(tab.url);
    return url.origin === channel.origin && !url.username && !url.password ? tab : null;
  }
  const tab = await active();
  if (!tab) return {status:'wrong'};
  const frames = await browser.scripting.executeScript({
    target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:readMerchantContext,args:[channel.brand,channel.origin]
  });
  const current = await active();
  if (current?.id !== tab.id || current.url !== tab.url || frames.length !== 1 ||
      frames[0].frameId !== 0 || !await browser.permissions.contains(grant)) return {status:'changed'};
  const result = frames[0].result;
  if (result?.status === 'identified' && typeof result.identity === 'string' &&
      result.identity.trim() && result.identity.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(result.identity))
    return {status:'identified',identity:result.identity};
  return {status:result?.status === 'page' ? 'page' : 'wrong'};
}
