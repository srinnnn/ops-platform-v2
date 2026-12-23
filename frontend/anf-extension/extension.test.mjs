import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';

const {JSDOM} = createRequire(new URL('../frontend/package.json', import.meta.url))('jsdom');
const source = file => readFileSync(new URL('./extension/' + file, import.meta.url), 'utf8');
const manifest = JSON.parse(source('manifest.json'));
const origin = 'https://rscsiyu-sit.baozun.com';
const pioneer = 'https://pioneer.baozun.com';
const id = 'test-anf';
const request = {type: 'OPS_ANF_COLLECT_V1', requestId: 'a'.repeat(32), brand: 'ANF', activityId: 'P33659',
  preparation_id: 'prep-test', preview_sha256: 'b'.repeat(64)};
const cancel = {type: 'OPS_ANF_CANCEL_V1', requestId: request.requestId};
function event() {
  const listeners = [];
  return {addListener: fn => listeners.push(fn), emit: (...args) => listeners.forEach(fn => fn(...args))};
}

// Simulate the separate service worker and two isolated top-frame contexts.
// Disconnect is notified only to the opposite endpoint, as with Chrome Ports.
function connect(name, sender, handler) {
  const pair = [0, 1].map(() => ({name, onMessage: event(), onDisconnect: event()}));
  let open = true;
  pair.forEach((port, index) => {
    const other = pair[1 - index];
    port.postMessage = value => {
      if (!open) throw new Error('closed port');
      queueMicrotask(() => other.onMessage.emit(structuredClone(value)));
    };
    port.disconnect = () => {
      if (!open) return;
      open = false;
      queueMicrotask(() => other.onDisconnect.emit());
    };
  });
  pair[1].sender = sender;
  handler.emit(pair[1]);
  return pair[0];
}

function merchant(t, opts = {}) {
  const brand = opts.brand || 'ANF';
  const shop = brand + '微信小程序旗舰店';
  const dom = new JSDOM('<div class="unex-org-select"><span class="ant-select-selection-selected-value">' +
    (opts.shop || shop) + '</span></div><main><div>促销详情</div><div>名称：样例 优先级：1 ' +
    '有效日期：2026-12-01 00:00:00 - 2026-12-31 00:00:00 促销ID：' + (opts.activity || 'P33659') +
    '</div><div>展示标签：-- 成本来源：渠道 适用店铺 店铺范围：以下指定店铺' + (opts.scope || shop) +
    ' 可见范围</div><button id="category"><span>查看已选分类</span></button></main>',
    {url: pioneer + '/marketing/promotion/list'});
  const {window} = dom;
  const {document} = window;
  t.after(() => window.close());
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {get() { return this.textContent; }});
  window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [1]; };
  const visits = [];
  const total = opts.total ?? 21;
  let width = opts.width || 10, last = Math.ceil(total / width);
  let round = 0;
  function open() {
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button id="preview">预览筛选结果</button>' +
      '<table><thead><tr><th>商品信息</th><th>商品名称</th><th>销售价</th><th>上下架状态</th></tr></thead>' +
      '<tbody></tbody></table><div hidden class="ant-pagination">共 999 条</div><div class="ant-pagination">' +
      '<span id="total"></span><span class="ant-pagination-item-active">1</span>' +
      (opts.noJump ? '' : '<button class="ant-pagination-item-' + last + '">' + last + '</button>') +
      '<button class="ant-pagination-next">下一页</button><span class="ant-pagination-options-size-changer">' +
      '每页' + width + '条</span></div></div>');
    const next = document.querySelector('.ant-pagination-next');
    const changer = document.querySelector('.ant-pagination-options-size-changer');
    if (opts.width) {
      changer.setAttribute('role','combobox');
      changer.setAttribute('aria-controls','sizes');
      changer.onclick = () => {
        document.body.insertAdjacentHTML('beforeend','<ul id="sizes" role="listbox"><li role="option">每页20条</li><li role="option">每页50条</li><li role="option">每页100条</li></ul>');
        document.querySelector('#sizes').lastChild.onclick = () => {
          document.querySelector('#sizes').remove();
          changer.textContent = '每页100条';
          if (opts.noResize) return;
          width = 100;
          last = Math.ceil(total / width);
          if (jump) {
            jump.className = 'ant-pagination-item-' + last;
            jump.textContent = last;
          }
          setTimeout(() => render(1), 5);
        };
      };
    }
    function render(page) {
      visits.push(page);
      if (opts.unresponsive || opts.stale && round > 1) return;
      if (opts.spinner && round > 1) {
        const root = document.querySelector('[role=dialog]');
        root.classList.add('ant-spin-spinning');
        setTimeout(() => {
          root.classList.remove('ant-spin-spinning');
          if (opts.error) root.insertAdjacentHTML('beforeend', '<div role="alert">请重新登录</div>');
        }, 10);
        return;
      }
      if (opts.delay) {
        document.querySelector('.ant-pagination-item-active').textContent = page;
        document.querySelector('#total').textContent = '共 0 条';
        document.querySelector('tbody').innerHTML = '<tr></tr>';
        setTimeout(() => commit(page), 10);
        return;
      }
      commit(page);
    }
    function commit(page) {
      const model = {document, round, page, total, active: page, disabled: page === last,
        codes: Array.from({length: Math.min(width, total - (page - 1) * width)}, (_, n) =>
          'S' + String((page - 1) * width + n).padStart(4, '0'))};
      opts.change?.(model);
      document.querySelector('.ant-pagination-item-active').textContent = model.active;
      document.querySelector('#total').textContent = '共 ' + model.total + ' 条';
      document.querySelector('tbody').innerHTML = model.codes.map(code =>
        '<tr class="ant-table-row"><td>SPU编码: ' + code + '</td><td>非必需名称</td><td>99</td><td>上架</td></tr>').join('');
      next.classList.toggle('ant-pagination-disabled', model.disabled);
      next.onclick = () => render(page + 1);
    }
    document.querySelector('#preview').onclick = () => { round++; render(1); };
    const jump = document.querySelector('.ant-pagination-item-' + last);
    if (jump) jump.onclick = () => render(last);
  }
  document.querySelector('#category').onclick = open;
  if (opts.opened) open();
  const runtime = {id, onMessage: event(), onConnect: event()};
  runInNewContext(source('pioneer.js'), {window, document, location: window.location, chrome: {runtime},
    getComputedStyle: window.getComputedStyle.bind(window), MutationObserver: window.MutationObserver,
    TextEncoder, AbortController, clearTimeout, setTimeout: fn => setTimeout(fn, 350)});
  return {visits, runtime};
}

function environment(t, merchants, overrides = {}, authorize = (_, response) => response) {
  const relay = {id, onConnect: event()};
  const tabs = {
    query: async ({url}) => {
      assert.equal(url, pioneer + '/*');
      return merchants.map((_, index) => ({id: index}));
    },
    sendMessage: (tab, spec, target) => new Promise(resolve => {
      assert.equal(target.frameId, 0);
      merchants[tab].runtime.onMessage.emit(spec, {id}, resolve);
    }),
    connect: (tab, {name, frameId}) => {
      assert.equal(frameId, 0);
      return connect(name, {id}, merchants[tab].runtime.onConnect);
    }
  };
  runInNewContext(source('relay.js'), {chrome: {runtime: relay, tabs}, clearTimeout, setTimeout});
  const replies = [], checks = [], hide = new Set();
  const fetch = async (url, init) => {
    checks.push({url, init});
    const body = {authorized: true, brand: url.endsWith('HCO0S01') ? 'HCO' : 'ANF',
      preparation_id: request.preparation_id, preview_sha256: request.preview_sha256};
    return authorize(checks.length, {status: 200, json: async () => body}, body);
  };
  const incoming = event();
  let resolveResult;
  const result = new Promise(resolve => { resolveResult = resolve; });
  const window = {
    postMessage(message, target) {
      assert.equal(target, origin);
      replies.push(structuredClone(message));
      if (message.type === 'OPS_ANF_RESULT_V1') resolveResult(structuredClone(message));
    },
    addEventListener(key, fn) {
      if (key === 'message') incoming.addListener(fn);
      if (key === 'pagehide') hide.add(fn);
    },
    removeEventListener(key, fn) { if (key === 'pagehide') hide.delete(fn); }
  };
  window.top = window;
  const sender = {id, frameId: 0, origin, tab: {id: 100}, url: origin + '/workspace', ...overrides};
  const runtime = {id, getManifest: () => manifest, connect: ({name}) => connect(name, sender, relay.onConnect)};
  runInNewContext(source('portal.js'), {window, chrome: {runtime}, location: {origin},
    setInterval, clearInterval, setTimeout, clearTimeout, fetch, AbortController});
  const send = (data, event = {}) => incoming.emit({data, source: window, origin, ...event});
  return {send, replies, result, checks, leave: () => hide.forEach(fn => fn())};
}

test('仅中台与 Pioneer 常驻，设备仅使用定时唤醒，商家按站点授权，活动复查不新增执行页', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '0.2.13');
  assert.equal(manifest.name, '员工数字工作站');
  assert.deepEqual(manifest.action, {default_title:manifest.name,default_popup:'popup.html'});
  assert.deepEqual(manifest.background, {service_worker:'worker.mjs',type:'module'});
  assert.deepEqual(manifest.host_permissions, [origin + '/*', pioneer + '/*']);
  assert.deepEqual(manifest.permissions,['alarms']);
  assert.deepEqual(manifest.optional_permissions,['scripting']);
  assert.deepEqual(manifest.optional_host_permissions,[
    'weisas-admin.baozun.com','store.weixin.qq.com','innoadmin.innourl.cn','master.weimob.com',
    'qn.taobao.com','oms4.baozun.com','work.taobao.com','myseller.taobao.com'
  ].map(host=>'https://'+host+'/*'));
  assert.deepEqual(manifest.content_scripts, [
    {matches: [origin + '/*'], js: ['desk.js']}, {matches: [pioneer + '/*'], js: [
      'pioneer-api.js','activity-scope.js','activity-list.js','product-query.js','async-verify.js','review.js','source.js'
    ]}]);
  for (const field of ['externally_connectable', 'web_accessible_resources', 'devtools_page']) {
    assert.equal(manifest[field], undefined);
  }
  const worker = source(manifest.background.service_worker);
  assert.match(worker,/from '\.\/background\.js'/);
  assert.doesNotMatch(worker,/jobs\.js|pioneer\.js|portal\.js|relay\.js|anf-job|tabs\.(remove|update|duplicate)|window\.open|document\.|\.click\(|querySelector|playwright/i);
  assert.equal(worker.match(/tabs\.create/g)?.length,1);
  assert.match(worker,/openBapePermission=\(\)=>navigation\.openTab\(chrome\.runtime\.getURL\('options\.html'\)\+'#bape'\)/);
  assert.match(worker,/openTab: url => chrome\.tabs\.create\(\{ url \}\)/);
  assert.doesNotMatch(worker,/debugger|nativeMessaging|XMLHttpRequest|WebSocket|document\.cookie|localStorage|sessionStorage|sendBeacon|eval\(|fetch\(/);
  for (const file of ['background.js',...manifest.content_scripts.flatMap(s=>s.js)]) {
    assert.doesNotMatch(source(file), /tabs\.(create|remove|duplicate)|window\.open|document\.|\.click\(|querySelector|playwright/i);
    assert.doesNotMatch(source(file).replace('chrome.tabs.update(id,{active:true})',''), /tabs\.update/);
    assert.doesNotMatch(source(file), /debugger|nativeMessaging|XMLHttpRequest|WebSocket|document\.cookie|localStorage|sessionStorage|sendBeacon|eval\(/);
    assert.equal((source(file).match(/fetch\(/g) || []).length, file==='desk.js' ? 3 : file==='pioneer-api.js' ? 1 : 0);
    if (file === 'desk.js') {
      assert.match(source(file),/const path=origin\+'\/api\/core\/v1\/automation\/review-recovery\/'\+execution_id/);
      assert.match(source(file),/fetch\(url,\{method:write\?'POST':'GET',mode:'same-origin',credentials:'same-origin',\s*cache:'no-store',redirect:'error'/);
      assert.match(source(file),/const url=origin\+'\/api\/p4\/v1\/rapido\/promotion-reader\/'\+operation;\s*const reply=await fetch\(url,\{method:'POST',mode:'same-origin',credentials:'same-origin'/);
      assert.deepEqual(source(file).match(/cookieStore\.get\([^)]+\)/g),["cookieStore.get('__Host-ops-core-csrf')"]);
    }
    if (file === 'desk.js') assert.match(source(file), /fetch\(origin\+'\/api\/core\/v1\/me'\+suffix,\{\s*method:'GET',credentials:'same-origin',mode:'same-origin',redirect:'error'/);
  }
});

test('同源和同一窗口握手，错误来源、错误请求号及子框架均不能触发读取', async t => {
  const page = merchant(t);
  const env = environment(t, [page], {frameId: 1});
  env.send(request, {origin: pioneer});
  env.send(request, {source: {}});
  env.send({...request, requestId: 'x'});
  assert.deepEqual(env.replies, []);
  const ping = {type: 'OPS_ANF_PING_V1', requestId: '1'.repeat(32)};
  env.send(ping);
  assert.deepEqual(env.replies, [{type: 'OPS_ANF_READY_V1', requestId: ping.requestId, version: manifest.version}]);
  env.send(request);
  assert.equal((await env.result).ok, false);
  assert.deepEqual(page.visits, []);
});

test('缺失预览凭据或授权响应不匹配时不连接 Pioneer', async t => {
  const page = merchant(t);
  for (const invalid of [{preparation_id: undefined}, {preparation_id: 'bad\nid'}, {preview_sha256: '123'}]) {
    const env = environment(t, [page]);
    env.send({...request, ...invalid});
    assert.equal((await env.result).ok, false);
    assert.equal(env.checks.length, 0);
  }
  for (const mismatch of [{brand: 'HCO'}, {authorized: 'true'}, {preparation_id: 'other'}, {preview_sha256: 'f'.repeat(64)}]) {
    const env = environment(t, [page], {}, (_, response, body) => ({...response, json: () => ({...body, ...mismatch})}));
    env.send(request);
    assert.equal((await env.result).ok, false);
    assert.equal(env.checks.length, 1);
  }
  assert.deepEqual(page.visits, []);
});

for (const stage of [1, 2]) {
  test('第 ' + stage + ' 次授权被拒绝时不向中台披露编码', async t => {
    const page = merchant(t, {total: 2});
    const env = environment(t, [page], {}, (step, response) => step === stage ? {...response, status: 403} : response);
    env.send(request);
    const result = await env.result;
    assert.equal(result.ok, false);
    assert.match(result.message, /权限/);
    assert.deepEqual(page.visits, stage === 1 ? [] : [1, 1]);
    assert.doesNotMatch(JSON.stringify(env.replies), /S0000|capture/);
  });
  for (const action of ['取消', '离开页面']) {
    test('等待第 ' + stage + ' 次授权时' + action + '，迟到的成功响应无效', async t => {
      const ready = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const page = merchant(t, {total: 2});
      const env = environment(t, [page], {}, async (step, response) => {
        if (step === stage) {
          ready.resolve();
          await gate.promise;
        }
        return response;
      });
      env.send(request);
      await ready.promise;
      env.send({...cancel, requestId: 'c'.repeat(32)});
      env.send(cancel, {origin: pioneer});
      const signal = env.checks[stage - 1].init.signal;
      assert.equal(signal.aborted, false);
      if (action === '取消') env.send(cancel);
      else env.leave();
      assert.equal(signal.aborted, true);
      gate.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(page.visits, stage === 1 ? [] : [1, 1]);
      assert.equal(env.replies.some(msg => msg.type === 'OPS_ANF_RESULT_V1'), false);
    });
  }
}

test('自动打开分类并核对商品，跳过隐藏分页和其他活动，第二次独立读取首尾', async t => {
  const other = merchant(t, {activity: 'P999'});
  const page = merchant(t);
  const env = environment(t, [other, page]);
  env.send(request);
  const reply = await env.result;
  assert.equal(reply.ok, true, reply.message);
  assert.deepEqual(other.visits, []);
  assert.deepEqual(page.visits, [1, 2, 3, 1, 3]);
  assert.equal(env.checks.length, 2);
  for (const {url, init} of env.checks) {
    assert.equal(url, origin + '/api/p4/v1/anf/browser-comparisons?brand_id=e4df136a99874a164cf5910e8f8921c9&application_id=p4-anf-hco-review&shop_id=ANF0S01');
    const {signal, ...options} = init;
    assert.deepEqual(structuredClone(options), {method: 'GET', credentials: 'same-origin', mode: 'same-origin',
      cache: 'no-store', redirect: 'error', headers: {'X-Anf-Preparation': request.preparation_id,
        'X-Anf-Preview': request.preview_sha256}});
  }
  const codes = Array.from({length: 21}, (_, i) => 'S' + String(i).padStart(4, '0'));
  assert.deepEqual(reply, {type: 'OPS_ANF_RESULT_V1', requestId: request.requestId, ok: true,
    capture: {brand: 'ANF', activity_id: 'P33659', shop_id: 'ANF0S01', total: 21,
      pages: [{number: 1, codes: codes.slice(0, 10)}, {number: 2, codes: codes.slice(10, 20)}, {number: 3, codes: codes.slice(20)}],
      first_codes: codes.slice(0, 10), last_codes: ['S0020']}});
  assert.ok(env.replies.some(r => r.type === 'OPS_ANF_PROGRESS_V1' && r.message.includes('21 / 21')));
  assert.doesNotMatch(JSON.stringify(env.replies), /非必需名称|微信小程序旗舰店/);
});

test('HCO 已打开的预览单页复读，首尾均取自第二次读取', async t => {
  const page = merchant(t, {brand: 'HCO', total: 2, opened: true});
  const env = environment(t, [page]);
  env.send({...request, brand: 'HCO'});
  const reply = await env.result;
  assert.equal(reply.ok, true, reply.message);
  assert.deepEqual(page.visits, [1, 1]);
  assert.equal(reply.capture.shop_id, 'HCO0S01');
  assert.equal(env.checks.length, 2);
  assert.ok(env.checks.every(c => c.url === origin + '/api/p4/v1/anf/browser-comparisons?brand_id=ac21743329a6a4f80f7be4438c19c5ef&application_id=p4-anf-hco-review&shop_id=HCO0S01'));
  assert.deepEqual(reply.capture.first_codes, ['S0000', 'S0001']);
  assert.deepEqual(reply.capture.last_codes, ['S0000', 'S0001']);
});

test('无末页链接时再次顺序翻页', async t => {
  const page = merchant(t, {noJump: true});
  const env = environment(t, [page]);
  env.send(request);
  assert.equal((await env.result).ok, true);
  assert.deepEqual(page.visits, [1, 2, 3, 1, 2, 3]);
});

test('翻页先出现页码和 0 条占位信息时等候商品实际返回', async t => {
  const page = merchant(t, {delay: true});
  const env = environment(t, [page]);
  env.send(request);
  const reply = await env.result;
  assert.equal(reply.ok, true, reply.message);
  assert.deepEqual(page.visits, [1, 2, 3, 1, 3]);
});

test('同一请求号重复送达只读一次，新页面请求不干扰原请求', async t => {
  const page = merchant(t, {total: 1, delay: true});
  const env = environment(t, [page]);
  env.send(request);
  env.send(request);
  const other = environment(t, [page]);
  other.send({...request, requestId: 'b'.repeat(32)});
  assert.match((await other.result).message, /正在读取/);
  assert.equal((await env.result).ok, true);
  assert.deepEqual(page.visits, [1, 1]);
});

test('其他来源伪造同源工作站 URL 不能连接中继', async t => {
  const page = merchant(t);
  const env = environment(t, [page], {origin: origin + '.invalid'});
  env.send(request);
  assert.equal((await env.result).ok, false);
  assert.deepEqual(page.visits, []);
});

for (const [name, specs, expected] of [
  ['未登录', [], /登录 Pioneer/],
  ['活动编号不一致', [{activity: 'P17'}], /活动编号/],
  ['重复活动详情', [{}, {}], /多个匹配/],
  ['店铺不匹配', [{shop: '其他店铺'}], /店铺/],
  ['活动不适用', [{scope: 'HCO微信小程序旗舰店'}], /店铺/],
  ['空商品', [{total: 0}], /0 条/],
  ['读取中切店', [{change: m => {
    if (m.page === 2) m.document.querySelector('.ant-select-selection-selected-value').textContent = '其他店铺';
  }}], /店铺或活动/],
  ['总数变化', [{change: m => { if (m.page === 2) m.total++; }}], /总数/],
  ['分页提前结束', [{change: m => { if (m.page === 2) m.disabled = true; }}], /行数/],
  ['页面重复', [{total: 30, change: m => {
    if (m.page === 3) m.codes = Array.from({length: 10}, (_, i) => 'S000' + i);
  }}], /重复/],
  ['缺少编码', [{change: m => { m.codes[0] = ''; }}], /SPU/],
  ['复核首页变化', [{change: m => { if (m.round === 2 && m.page === 1) m.codes[0] = 'OTHER'; }}], /首页/],
  ['复核末页变化', [{change: m => { if (m.round === 2 && m.page === 3) m.codes[0] = 'OTHER'; }}], /内容变化/],
  ['单页没有重新渲染', [{total: 1, stale: true}], /未能确认/],
  ['单页转圈后保留旧行', [{total: 2, spinner: true}], /未能确认/],
  ['单页重读时登录已过期', [{total: 2, spinner: true, error: true}], /登录失效/],
  ['翻页跳号', [{change: m => { if (m.page === 2) m.active = 3; }}], /未能确认/],
  ['预览超时', [{unresponsive: true}], /超时/]
]) {
  test(name + '时不给出商品清单', async t => {
    const pages = specs.map(options => merchant(t, options));
    const env = environment(t, pages);
    env.send(request);
    const result = await env.result;
    assert.equal(result.ok, false);
    assert.match(result.message, expected);
    assert.equal(result.capture, undefined);
    assert.equal(env.replies.filter(reply => reply.type === 'OPS_ANF_RESULT_V1').length, 1);
  });
}

for (const [brand, width, total] of [['HCO',20,8137],['ANF',50,115],['HCO',100,201],['ANF',20,15]]) {
  test(brand+' 从每页 '+width+' 条读取 '+total+' 条，首尾独立复核', async t => {
    const page = merchant(t, {brand, total, width});
    const env = environment(t, [page]);
    env.send({...request, brand});
    const result = await env.result;
    assert.equal(result.ok,true,result.message);
    const n = Math.ceil(total / 100);
    assert.equal(result.capture.pages.length,n);
    assert.deepEqual(result.capture.pages.flatMap(p => p.codes),Array.from({length:total},(_,i)=>'S'+String(i).padStart(4,'0')));
    assert.deepEqual(page.visits,[...(width < 100 && total > width ? [1] : []),
      ...Array.from({length:n},(_,i)=>i+1),1,...(n>1 ? [n] : [])]);
    assert.ok(env.replies.some(r=>r.message?.includes('第 '+n+' / '+n+' 页')));
  });
}
test('分页标签已变但表格未刷新时拒绝提交',async t=>{
  const env=environment(t,[merchant(t,{total:201,width:20,noResize:true})]);
  env.send(request);
  const result=await env.result;
  assert.equal(result.ok,false);
  assert.match(result.message,/每页 100/);
  assert.equal(result.capture,undefined);
});
