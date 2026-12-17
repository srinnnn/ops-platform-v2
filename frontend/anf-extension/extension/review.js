'use strict';

globalThis.collectReview = async ({brand, activityId, signal, onProgress}) => {
  const started = Date.now();
  signal?.throwIfAborted();
  const shop = brand + '0S01';
  const {request, detail} = globalThis.pioneerAPI(shop);
  const controller = new AbortController();
  const stop = controller.signal;
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, {once:true});
  const products = new Map();

  // Approved promotions may be scheduled (2) or already active (6).
  const eligible = row => row.status === 2 && (row.finalStatus === 2 || row.finalStatus === 6);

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
      throw new Error('活动类型或状态发生变化，请按先锋最新配置重新核对。');
    }
    if (!Number.isSafeInteger(info.promotionType) || typeof info.displayTag !== 'string' ||
        typeof info.sharable !== 'boolean' || typeof info.shareType !== 'string' || !info.shareType.trim() ||
        typeof limit.limitAll !== 'boolean') {
      throw new Error('活动标签、商品范围或优惠规则不完整，请核对先锋活动详情。');
    }
    if (limit.limitAll) {
      if (typeof info.lastModifyTime !== 'string' ||
          !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \+0800$/.test(info.lastModifyTime)) {
        throw new Error('无法确认同期活动的修改时间，请核对先锋活动详情。');
      }
    }
    return {
      id:row.bizId, start:info.beginTime, end:info.endTime, label:info.displayTag,
      sharable:info.sharable, shareType:info.shareType, kind:info.promotionType, all_products:limit.limitAll
    };
  }

  async function snapshot() {
    const [data, rows] = await Promise.all([
      detail(activityId, stop), globalThis.listPromotions({shop, activityId, request, signal:stop})
    ]);
    const scope = globalThis.activityScope({brand, activityId, detail:data});
    const selected = rows.find(row => row.bizId === activityId);
    if (!selected || !eligible(selected)) throw new Error('请检查店铺和活动编号，目标活动须已排期或正在生效。');
    if (selected.promotionType === null || selected.subType === 'CARRIAGE_ACTIVITY' ||
        (selected.subType === 'ITEM_ACTIVITY' && selected.promotionType === 6)) {
      throw new Error('无法确认目标商品优惠类型，请核对活动编号和促销类型。');
    }
    const target = promotion(selected, data);
    const peers = rows.filter(row => row !== selected && eligible(row) &&
      row.subType === selected.subType && row.promotionType === target.kind &&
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
      if (error.code === 'UNKNOWN_PRODUCT_SCOPE') return {peer:null, stamp:null};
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
    const evidence = {target:initial.target, peers, scan:initial.scan, list_total:initial.scan.length,
      elapsed_ms:Math.max(0,Date.now()-started)};
    return {...capture, evidence};
  } finally {
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
};
