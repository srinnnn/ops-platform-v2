import {ReviewError, type Failure} from './api';
import {BIORE_EXTENSION_NAMESPACE} from './constants';
import type {Product} from './types';

export class CollectionFailure extends ReviewError {
  constructor(readonly reason: Failure) { super(reason); }
}
const interrupted = '插件响应中断，已保留原单。请检查插件授权、千牛和 OMS 登录状态后核对原单。';
const shopCode = 'BIORE0S04';
const shopName = '碧柔天猫官方旗舰店（新）';
type Action = 'qn.coupons' | 'qn.gifts' | 'qn.price' | 'oms.searchSpInfoList' | 'oms.searchSingleSpInfo';

function rpc<T>(action: Action, payload: object, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const requestId = crypto.randomUUID();
  const namespace = BIORE_EXTENSION_NAMESPACE;
  const origin = window.location.origin;
  return new Promise((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', stop);
    }
    function stop() {
      cleanup();
      reject(new ReviewError(interrupted));
    }
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (event.origin !== origin || event.source !== window || reply?.kind !== 'OPS_WORKSTATION_RPC_RESULT_V1' ||
          reply.namespace !== namespace || reply.requestId !== requestId) return;
      cleanup();
      const result = reply.data;
      if (reply.ok !== true) return stop();
      if (result?.ok === true && result.data) return resolve(result.data);
      if (result?.ok !== false) return stop();
      switch (result.code) {
        case 'WRONG_SHOP': case 'LOGIN_REQUIRED': case 'CAPTURE_INCOMPLETE':
          return reject(new CollectionFailure(result.code));
        case 'ACCESS_REQUIRED': return reject(new ReviewError('请在插件设置中授权千牛与 OMS 后继续原单。'));
        case 'TAB_REQUIRED': return reject(new ReviewError('请打开已登录的千牛和 OMS 页面，确保插件已生效后继续原单。'));
        case 'INVALID_QUERY': case 'INVALID_RESPONSE': return reject(new CollectionFailure('CAPTURE_INCOMPLETE'));
        default: stop();
      }
    }
    const timer = window.setTimeout(stop, 45000);
    window.addEventListener('message', receive);
    signal.addEventListener('abort', stop, {once: true});
    try { window.postMessage({kind: 'OPS_WORKSTATION_RPC_V1', namespace, action, payload, requestId}, origin); }
    catch { stop(); }
  });
}

interface Coupon {
  coupon_id: string; amount: string; threshold: string; claimed: number; total: number;
  claim_start: string; claim_end: string; use_start: string; use_end: string;
}
interface Activity {id: string; spDocNo: string; shopCode: string; shopName: string}
interface Rule {
  rulePrice: number | string | null;
  spRuleDetailList: {rdSkuType: string; skuList: {pfSkuId: string}[]}[];
  spGiftList: {once: number; spGiftSkuList: {skuName: string}[]}[];
}
interface Detail extends Activity {
  spRuleList: Rule[]; spInfoTimeSlotList: {isPresell: boolean | null}[];
  status: string; buyerMemo: string | null; sellerMemo: string | null; attendPromotionMemberSwitch: boolean | null;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new CollectionFailure('CAPTURE_INCOMPLETE');
}

async function pages<T>(action: 'qn.coupons' | 'qn.gifts' | 'oms.searchSpInfoList', signal: AbortSignal,
  id: (item: T) => string, itemId?: string) {
  const first = action === 'oms.searchSpInfoList' ? 0 : 1;
  const result: T[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  for (let page = first; page < first + 100; page++) {
    const data = await rpc<{page: number; total: number; item_id?: string; coupons: T[]; activities: T[]}>(
      action, {page, itemId}, signal);
    const rows = itemId ? data.coupons : data.activities;
    check(data.page === page && Number.isSafeInteger(data.total) && (total == null || total === data.total) &&
      (!itemId || data.item_id === itemId) && Array.isArray(rows));
    total = data.total;
    for (const row of rows) {
      const key = id(row);
      check(key && !seen.has(key));
      seen.add(key);
      result.push(row);
    }
    if (result.length === total) return result;
    check(rows.length && result.length < total);
  }
  throw new CollectionFailure('CAPTURE_INCOMPLETE');
}

function orderRules(details: Detail[], sku: string | null) {
  return details.flatMap(activity => activity.spRuleList.flatMap(rule => {
    const scopes = rule.spRuleDetailList;
    const explicit = scopes.length && scopes.every(scope => scope.rdSkuType === '7' && scope.skuList.length);
    if (sku && explicit && !scopes.some(scope => scope.skuList.some(s => String(s.pfSkuId) === sku))) return [];
    const gifts = rule.spGiftList.flatMap(group => group.spGiftSkuList.map(gift => ({
      name: gift.skuName, quantity: Number.isSafeInteger(group.once) && group.once > 0 ? group.once : null,
    })));
    const slots = activity.spInfoTimeSlotList;
    return [{
      activity_code: activity.spDocNo, sku_id: explicit ? sku : null,
      active: activity.status === '7' ? true : activity.status === '9' ? false : null,
      threshold: rule.rulePrice, gifts: gifts.length && gifts.every(g => g.name) ? gifts : null,
      presale: slots.some(slot => slot.isPresell === true) ? true :
        slots.length && slots.every(slot => slot.isPresell === false) ? false : null,
      // 未证明不限人群时保留待确认，不能把条件加赠当成固定赠品。
      audience: activity.attendPromotionMemberSwitch === true ? 'member' : null,
      memo: activity.buyerMemo ?? activity.sellerMemo,
    }];
  }));
}

export async function collect(entries: Product[], signal: AbortSignal, progress: (text: string) => void) {
  const now = Date.now();
  progress('正在读取千牛商品买赠…');
  const gifts = await pages<{activity_id: string}>('qn.gifts', signal, row => row.activity_id);
  progress('正在读取 OMS 加赠活动…');
  const activities = await pages<Activity>('oms.searchSpInfoList', signal, row => row.id);
  const details: Detail[] = [];
  for (const {id, spDocNo, shopCode: code, shopName: name} of activities) {
    if (code !== shopCode || name !== shopName) throw new CollectionFailure('WRONG_SHOP');
    progress('正在读取 OMS 加赠规则 ' + (details.length + 1) + ' / ' + activities.length);
    const detail = await rpc<Detail>('oms.searchSingleSpInfo', {id, spDocNo, shopCode}, signal);
    check(detail.id === id && detail.spDocNo === spDocNo && detail.shopCode === shopCode &&
      detail.shopName === shopName && Array.isArray(detail.spRuleList));
    details.push(detail);
  }
  const products = new Map<string, Product[]>();
  for (const {item_id, sku_id} of entries) {
    const group = products.get(item_id) ?? [];
    group.push({item_id, sku_id});
    products.set(item_id, group);
  }
  const seller = [], orders = [];
  let count = 0;
  for (const [itemId, group] of products) {
    progress('正在读取千牛优惠券和普惠券后价 ' + (++count) + ' / ' + products.size);
    const rows = await pages<Coupon>('qn.coupons', signal, row => row.coupon_id, itemId);
    const coupons = rows.map(({coupon_id, amount, threshold, total, claimed, claim_start, claim_end, use_start, use_end}) => ({
      coupon_id, amount, threshold, total, claimed,
      ended: now >= Date.parse(claim_end) || now >= Date.parse(use_end) ? true :
        now >= Date.parse(claim_start) && now >= Date.parse(use_start) ? false : null,
    }));
    const prices = await rpc<{item_id: string; skus: {sku_id: string; price: string}[]}>('qn.price', {itemId}, signal);
    check(prices.item_id === itemId && Array.isArray(prices.skus));
    for (const product of group) {
      // 店铺活动名称无法证明具体 SKU 的赠品，缺少关联时交由服务端标为待确认。
      seller.push({...product, coupons, gifts: gifts.length ? null : [],
        common_coupon_price: prices.skus.find(s => s.sku_id === product.sku_id)?.price ?? null});
      orders.push({...product, rules: orderRules(details, product.sku_id)});
    }
  }
  return {captured_at: new Date(now).toISOString(),
    qianniu: {complete: true, shop_name: '碧柔官方旗舰店', items: seller},
    oms: {complete: true, shop_name: shopName, shop_code: shopCode, items: orders}};
}
