'use strict';

globalThis.collectReview = async ({brand, activityId, signal, onProgress}) => {
  const started = Date.now();
  signal?.throwIfAborted();
  // The list uses Shanghai wall times down to the second, including both endpoints.
  const clock = new Intl.DateTimeFormat('en', {
    timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'
  });
  const local = Object.fromEntries(clock.formatToParts(started).map(({type,value}) => [type,value]));
  const checkedAt = `${local.year}-${local.month}-${local.day} ${local.hour}:${local.minute}:${local.second}`;
  const shop = brand + '0S01';
  const {request, detail} = globalThis.pioneerAPI(shop);
  const controller = new AbortController();
  const stop = controller.signal;
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, {once:true});
  const products = new Map();

  function eligible(row) {
    if (row.endTime.slice(0,19) < checkedAt) return false;
    if (row.finalStatus === 20) return row.status === 1 || row.status === 20;
    if (row.status !== 2) return false;
    const hasBegun = row.beginTime.slice(0,19) <= checkedAt;
    return hasBegun ? row.finalStatus === 6 : row.finalStatus === 2;
  }
  const productPromotion = row => row.promotionType !== null && row.subType !== 'CARRIAGE_ACTIVITY' &&
    !(row.subType === 'ITEM_ACTIVITY' && [6,7].includes(row.promotionType));
  const itemOffer = row => row.subType === 'ITEM_ACTIVITY' && [0,2].includes(row.promotionType);

  function amount(value) {
    if (typeof value !== 'string' || value.length > 160 ||
        !/^(0|[1-9]\d*)(\.\d+)?$/.test(value) || !/[1-9]/.test(value)) return;
    return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
  }

  function offerText(row, rules) {
    if (!itemOffer(row) || !Array.isArray(rules) || !rules.length) return;
    const tiers = [];
    for (const rule of rules) {
      if (!Array.isArray(rule?.conditions) || rule.conditions.length !== 1 ||
          !Array.isArray(rule.rewards) || rule.rewards.length !== 1) return;
      const [condition] = rule.conditions, [reward] = rule.rewards;
      const threshold = amount(condition?.value), benefit = amount(reward?.value);
      if (!threshold || !benefit || (reward.baseValue !== undefined && reward.baseValue !== 0)) return;
      if (row.promotionType === 0 && condition.key === 0 && condition.unit === 4 &&
          reward.key === 1 && reward.unit === 4) {
        tiers.push('满 ' + threshold + ' 元减 ' + benefit + ' 元');
      } else if (row.promotionType === 2 && condition.key === 1 && condition.unit === 2 &&
          !threshold.includes('.') && reward.key === 2 && reward.unit === undefined && Number(benefit) <= 10) {
        tiers.push('满 ' + threshold + ' 件打 ' + benefit + ' 折');
      } else return;
    }
    const text = tiers.join('，');
    if (text.length <= 160) return text;
  }

  function promotion(row, data) {
    const info = data.baseInfo;
    const limit = data.baseLimit;
    if (row.bizId !== info.bizId || row.beginTime !== info.beginTime + ' +0800' ||
        row.endTime !== info.endTime + ' +0800') {
      throw new Error('活动列表与详情的编号或有效期不一致，请重新核对。');
    }
    if (row.bizId !== activityId && (typeof limit.limitAll !== 'boolean' ||
        info.status == null || info.promotionType == null || info.subType == null)) return null;
    if (info.promotionType !== row.promotionType || info.subType !== row.subType ||
        info.status !== row.status) {
      throw new Error('活动类型或状态发生变化，请按 Pioneer 最新配置重新核对。');
    }
    const offer = offerText(row, data.preferentialLimit?.rules);
    return {
      id:row.bizId, start:info.beginTime, end:info.endTime, label:info.displayTag,
      sharable:info.sharable, shareType:info.shareType, kind:info.promotionType, all_products:limit.limitAll,
      ...(offer ? {offer} : {})
    };
  }

  async function snapshot() {
    const rows = await globalThis.listPromotions({shop, activityId, request, signal:stop});
    const selected = rows.find(row => row.bizId === activityId);
    if (!selected || !eligible(selected)) {
      throw new Error('请核对店铺、活动编号和有效期，目标活动须在审核中、待生效或生效中。');
    }
    if (!productPromotion(selected)) {
      throw new Error('无法确认目标商品优惠类型，请核对活动编号和促销类型。');
    }
    const data = await detail(activityId, stop);
    const scope = globalThis.activityScope({brand, activityId, detail:data});
    const target = promotion(selected, data);
    const peers = rows.filter(row => row !== selected && eligible(row) && productPromotion(row) &&
      row.beginTime <= selected.endTime && row.endTime >= selected.beginTime);
    peers.sort((a,b) => a.bizId.localeCompare(b.bizId));
    // Send the full, minimal list so P4 can independently identify missing candidates.
    const scan = rows.map(row => ({
      id:row.bizId, shop:row.limitStoreCodes[0], sub_type:row.subType, kind:row.promotionType,
      start:row.beginTime.slice(0,19), end:row.endTime.slice(0,19),
      status:row.status, final_status:row.finalStatus
    })).sort((a,b) => a.id.localeCompare(b.id));
    const stamp = JSON.stringify([scope.stamp, target, selected, peers, scan]);
    return {scope, target, peers, scan, stamp};
  }

  function goods(scope) {
    const key = JSON.stringify(scope.conditionRoot);
    if (!products.has(key)) {
      const verifier = globalThis.createVerifier({
        brand, activityId:scope.activity.id, shop, signal:stop,
        onProgress:scope.activity.id === activityId ? onProgress : undefined
      });
      const reading = globalThis.collectProducts({
        shop, conditionRoot:scope.conditionRoot, request, onPage:verifier.push, signal:stop
      }).then(verifier.finish);
      products.set(key, reading);
    }
    return products.get(key);
  }

  async function peerDetail(row) {
    const data = await detail(row.bizId, stop);
    const peer = promotion(row, data);
    if (!peer) return {peer:null, stamp:null};
    let scope;
    try { scope = globalThis.activityScope({brand, activityId:row.bizId, detail:data, allowAll:true}); }
    catch (error) {
      if (error.code === 'UNKNOWN_PRODUCT_SCOPE' || error.code === 'UNKNOWN_PROMOTION_DETAILS')
        return {peer:null, stamp:null};
      throw error;
    }
    const stamp = JSON.stringify([peer, data.baseInfo.lastModifyTime, scope?.stamp]);
    return {peer, scope, stamp};
  }

  async function readPeers(rows) {
    const peers = [], stamps = [];
    for (const row of rows) {
      const {peer, scope, stamp} = await peerDetail(row);
      stamps.push(stamp);
      if (!peer) continue;
      if (scope) {
        const capture = await goods(scope);
        peer.codes = capture.pages.flatMap(page => page.codes);
      }
      peers.push(peer);
    }
    return {peers, stamps};
  }

  try {
    const initial = await snapshot();
    const [capture, {peers, stamps}] = await Promise.all([goods(initial.scope), readPeers(initial.peers)]);
    const final = await snapshot();
    stop.throwIfAborted();
    if (initial.stamp !== final.stamp) {
      throw new Error('复查期间活动详情或同期活动发生变化，请重新核对。');
    }
    for (const [index,row] of final.peers.entries()) {
      if ((await peerDetail(row)).stamp !== stamps[index]) {
        throw new Error('复查期间同期活动的商品范围或规则发生变化，请重新核对。');
      }
    }
    stop.throwIfAborted();
    const evidence = {target:initial.target, peers, scan:initial.scan, list_total:initial.scan.length, checked_at:checkedAt,
      elapsed_ms:Math.max(0,Date.now()-started)};
    // Keep each activity atomic. The server can recover omitted IDs from the complete scan.
    const result = {...capture, evidence};
    const size = value => new TextEncoder().encode(JSON.stringify(value)).length;
    const limit = 4 * 1024 * 1024 - 4096;
    if (size(result) > limit) {
      evidence.peers = [];
      let remaining = limit - size(result);
      if (remaining < 0) throw Error('本次活动商品数据超过回传上限，请核对商品范围。');
      for (const peer of peers) {
        const bytes = size(peer) + 1;
        if (bytes > remaining) continue;
        remaining -= bytes;
        evidence.peers.push(peer);
      }
    }
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
};
