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

  function promotion(row, data) {
    const info = data.baseInfo;
    const limit = data.baseLimit;
    if (row.bizId !== info.bizId || row.beginTime !== info.beginTime + ' +0800' ||
        row.endTime !== info.endTime + ' +0800') {
      throw new Error('活动列表与详情的编号或有效期不一致，请重新核对。');
    }
    if (!Number.isSafeInteger(info.promotionType) || typeof info.displayTag !== 'string' ||
        typeof info.sharable !== 'boolean' || typeof info.shareType !== 'string' || !info.shareType.trim() ||
        typeof limit.limitAll !== 'boolean') {
      throw new Error('活动标签、商品范围或优惠规则不完整，请核对先锋活动详情。');
    }
    if (limit.limitAll) {
      let selector;
      try { selector = typeof info.extensionInfo === 'string' && JSON.parse(info.extensionInfo); }
      catch { throw new Error('无法识别同期活动的商品范围，请核对先锋活动详情。'); }
      if (selector?.rangeType !== 'ALL' || selector.filterExcludeSpu !== false ||
          Object.keys(selector).length !== 2 || !limit.excludeItems || Array.isArray(limit.excludeItems) ||
          typeof limit.excludeItems !== 'object' || Object.keys(limit.excludeItems).length ||
          Object.keys(limit).some(key => key !== 'excludeItems' && key.startsWith('exclude') && limit[key])) {
        throw new Error('同期活动的排除商品范围无法确认，请核对先锋活动详情。');
      }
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
      detail(activityId, stop), globalThis.listPromotions({shop, request, signal:stop})
    ]);
    const scope = globalThis.activityScope({brand, activityId, detail:data});
    const active = rows.filter(row => row.status === 2 && row.finalStatus === 6);
    const selected = active.find(row => row.bizId === activityId);
    if (!selected) throw new Error('当前店铺没有找到生效中的目标活动，请核对活动编号和状态。');
    const target = promotion(selected, data);
    const peers = active.filter(row => row !== selected &&
      row.beginTime <= selected.endTime && row.endTime >= selected.beginTime);
    peers.sort((a,b) => a.bizId.localeCompare(b.bizId));
    const stamp = JSON.stringify([scope.stamp, target, selected, peers]);
    return {scope, target, peers, list_total:rows.length, stamp};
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
    const scope = peer.all_products ? null : globalThis.activityScope({brand, activityId:row.bizId, detail:data});
    const stamp = JSON.stringify([peer, data.baseInfo.lastModifyTime, scope?.stamp]);
    return {peer, scope, stamp};
  }

  async function readPeers(rows) {
    const peers = [], stamps = [];
    for (const row of rows) {
      const {peer, scope, stamp} = await peerDetail(row);
      if (scope) {
        const capture = await goods(scope);
        peer.codes = capture.pages.flatMap(page => page.codes);
      }
      peers.push(peer);
      stamps.push(stamp);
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
    const evidence = {target:initial.target, peers, list_total:initial.list_total, elapsed_ms:Math.max(0,Date.now()-started)};
    return {...capture, evidence};
  } finally {
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
};
