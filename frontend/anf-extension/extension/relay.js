'use strict';

const portalOrigin = 'https://rscsiyu-sit.baozun.com';
const pioneerOrigin = 'https://pioneer.baozun.com';
const openHint = '请在同一浏览器登录先锋，选择对应店铺，按活动编号查询后点“查看”，保留活动详情页再读取。';
const refreshHint = '无法核实先锋页面。请关闭多余的先锋页，刷新保留的页面并重新打开活动详情。';

export function installRelay(chrome, gate = {readers: new Set(), changing: false}) {
  chrome.runtime.onConnect.addListener(port => {
    if(port.name==='anf-task')return;
    const sender = port.sender;
    if (port.name !== 'anf-portal' || sender?.id !== chrome.runtime.id || sender.frameId !== 0 ||
        !sender.tab || sender.origin !== portalOrigin || !sender.url?.startsWith(portalOrigin + '/')) {
      port.disconnect();
      return;
    }
    if (gate.changing) {
      port.postMessage({kind: 'result', ok: false, message: '正在更换设备登记，请稍后重新核对商品。'});
      port.disconnect();
      return;
    }
    // Keep this scope until the portal finishes its second authorization check.
    gate.readers.add(port);
    port.onDisconnect.addListener(() => gate.readers.delete(port));
    let reader, probing, started = false, closed = false;
    function close() {
      closed = true;
      clearTimeout(probing);
      reader?.disconnect();
    }
    const fail = message => {
      if (closed) return;
      port.postMessage({kind: 'result', ok: false, message});
      close();
    };
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(async request => {
      if (started || closed) return;
      started = true;
      const {brand, activityId} = request ?? {};
      if (!['ANF', 'HCO'].includes(brand) || typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId)) {
        fail('请核对本次品牌和活动编号。');
        return;
      }
      port.postMessage({kind: 'progress', message: '正在核对先锋店铺和活动详情。'});
      probing = setTimeout(() => fail(refreshHint), 12000);
      try {
        const tabs = await chrome.tabs.query({url: pioneerOrigin + '/*'});
        if (closed) return;
        // Probe only the top frame. No facts from non-matching pages are returned to the portal.
        const probes = await Promise.all(tabs.map(async tab => ({
          id: tab.id,
          state: await chrome.tabs.sendMessage(tab.id, {kind: 'probe', brand, activityId}, {frameId: 0})
        })));
        clearTimeout(probing);
        if (closed) return;
        const found = probes.filter(probe => probe.state === 'matched');
        if (found.length > 1) {
          fail('先锋打开了多个匹配的活动详情。请只保留一个，再读取商品。');
          return;
        }
        if (!found.length) {
          fail(probes.some(p => p.state === 'shop') ? '活动店铺与本次品牌不一致。请核对先锋当前店铺和活动适用店铺。' : openHint);
          return;
        }
        reader = chrome.tabs.connect(found[0].id, {name: 'anf-pioneer', frameId: 0});
        reader.onDisconnect.addListener(() => fail('先锋页面已断开。请检查登录状态，重新打开对应的活动详情后再读取。'));
        reader.onMessage.addListener(reply => {
          if (closed) return;
          port.postMessage(reply);
          if (reply.kind === 'result') close();
        });
        reader.postMessage({brand, activityId});
      } catch {
        fail(refreshHint);
      }
    });
  });
}
