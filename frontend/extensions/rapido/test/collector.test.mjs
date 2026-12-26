import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {renderContent} from '../build-content.mjs';
import collector from '../collector.mjs';
import {INNO_ORIGIN, INNO_IMAGE_ORIGIN, fetchSameOrigin, verifyMerchantSubject} from '../inno-api.mjs';
import {collectCoupons, parseCouponDetailPage} from '../coupon-collector.mjs';
import {collectPromotion, listPromotions} from '../promotion-collector.mjs';

const {JSDOM} = createRequire(new URL('../../../frontend/package.json', import.meta.url))('jsdom');
const subject = '<span class="login_brand">三星法绅</span>';
const {window} = new JSDOM(subject, {url: INNO_ORIGIN + '/inno/bonus.php'});
const parseHtml = html => new window.DOMParser().parseFromString(html, 'text/html');
test.after(() => window.close());

function client(...responses) {
  const calls = [];
  async function fetchImpl(url, init) {
    assert.equal(new URL(url).origin, INNO_ORIGIN);
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.referrerPolicy, 'no-referrer');
    const path = url.slice(INNO_ORIGIN.length);
    calls.push({path, method: init.method, body: init.body && Object.fromEntries(init.body)});
    assert.ok(responses.length, '意外访问 ' + path);
    const response = responses.shift();
    return {url, status: 200, redirected: false,
      text: async () => typeof response === 'string' ? response : JSON.stringify(response)};
  }
  return {fetchImpl, parseHtml, calls};
}

test('同源查询拒绝外站、附加动作、伪造请求体及额外字段', async () => {
  const {fetchImpl, calls} = client();
  for (const [path, body] of [
    ['https://example.invalid/inno/bonus.php?from=pre'],
    ['/inno/bonus.php?act=edit&type_id=1&act=other'],
    ['/inno/promotion_rule.php?act=other'],
    ['/inno/promotion_rule.php?is_ajax=1', {act: 'other'}],
    ['/inno/promotion_rule.php?act=goods_query', {goods_ids: '{}', show_select: '1', keyword: '', extra: '1'}],
    ['/inno/goods.php?act=list', {act: 'query'}],
  ]) await assert.rejects(fetchSameOrigin(path, {fetchImpl, body}), {code: 'INVALID_REQUEST'});
  assert.deepEqual(calls, []);
});

test('主体须唯一，登录页、验证码、重定向和会话过期都先交回本人登录', async () => {
  for (const html of ['', subject + subject, subject.replace('三星法绅', '三星法绅分店')])
    assert.throws(() => verifyMerchantSubject(parseHtml(html)), {code: 'IDENTITY_MISMATCH'});
  for (const html of ['<input type=password>', '<input autocomplete=one-time-code>', '<input name=captcha>',
    '<meta http-equiv=refresh content="0;url=/inno/login.php">'])
    assert.throws(() => verifyMerchantSubject(parseHtml(subject + html)), {code: 'LOGIN_REQUIRED'});
  for (const response of [{status: 401}, {status: 403}, {status: 302}, {status: 200, redirected: true},
    {status: 200, url: INNO_ORIGIN + '/inno/login.php'}])
    await assert.rejects(listPromotions({fetchImpl: async () => response, parseHtml}), {code: 'LOGIN_REQUIRED'});
});

const couponTask = {taskId: 'task_1', standardSha256: 'b'.repeat(64), couponIds: ['B', 'A']};
const bonus = '/inno/bonus.php';
const couponDetail = id => bonus + '?act=edit&type_id=' + id;
function couponList(page, id, next = 'javascript:pageLink(3)') {
  return subject + '<script>listTable.filter.page="' + page + '";listTable.filter.page_count="2";' +
    'listTable.filter.page_size="1";listTable.filter.from="pre";listTable.filter.extra="PRIVATE";</script>' +
    '<span>总计 <b>2</b> 条记录</span><table><tr><th>编号</th><th>发布状态</th><th>操作</th></tr>' +
    '<tr><td>12345678-YHQ</td><td>已发布</td><td><a href="' + couponDetail(id) + '">编辑</a></td></tr></table>' +
    (page === 1 ? '<a href="' + next + '">下一页</a>' : '');
}
function couponForm(id) {
  return subject + '<form><input type="hidden" name="type_id" value="' + id + '"><table>' +
    '<tr><td>优惠券名称</td><td><input name=type_name value="冬季券"><input name=account value=PRIVATE></td></tr>' +
    '<tr><td>优惠券类型</td><td><select><option selected value=1>满减券</option></select></td></tr>' +
    '<tr><td>订单满</td><td><input value=120><input value=30><input id=csrf value=PRIVATE></td></tr>' +
    '<tr><td>有效期类型</td><td>规定时间</td></tr>' +
    '<tr><td>有效期</td><td><input value=2026-12-01><input value=2026-12-31></td></tr>' +
    '<tr><td>是否折上折</td><td><label><input type=radio checked>是</label><label><input type=radio>否</label></td></tr>' +
    '<tr><td>积分叠加使用</td><td><span class="btn_rc_rewrite selected">否</span></td></tr>' +
    '<tr><td>领券等级限制</td><td><label><input type=checkbox checked>金</label>' +
    '<label><input type=checkbox>银</label><label><input type=checkbox checked>铜</label></td></tr>' +
    '<tr><td>分享图片</td><td><label class="addLabel"><img src="' + INNO_IMAGE_ORIGIN + '/a.jpg?sig=PRIVATE#x"></label></td></tr>' +
    '<tr><td>优惠券描述</td><td><input type=tel value=PRIVATE><input name=email value=PRIVATE>' +
    '<textarea name=token>PRIVATE</textarea></td></tr><tr><td>其它</td><td><input value=PRIVATE></td></tr></table></form>';
}

test('列表核全后按冻结顺序取券，保留中文口径、勾选状态及去签名图片', async () => {
  const source = client(couponList(1, 'A'), couponList(2, 'B'), couponForm('B'), couponForm('A'));
  const result = await collectCoupons({...source, ...couponTask});
  assert.deepEqual(source.calls.map(call => call.path), [bonus + '?from=pre', bonus + '?from=pre&page_size=1&page=2',
    couponDetail('B'), couponDetail('A')]);
  assert.ok(source.calls.every(call => call.method === 'GET'));
  assert.deepEqual(result.platform_identity.coupon_ids, ['B', 'A']);
  assert.equal(result.platform_identity.coupon_brand_scope, 'UNKNOWN');
  assert.equal(result.platform_identity.coupon_shop_scope, 'UNKNOWN');
  assert.equal(result.operation, 'coupon');
  assert.equal(result.collection_complete, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|<input|<form|sig=/);
  const [{fields, number, publicationStatus}] = result.records;
  assert.equal(number, '12345678-YHQ');
  assert.equal(publicationStatus, '已发布');
  assert.equal(fields['订单满金额（元）'], '120');
  assert.equal(fields['抵扣金额（元）'], '30');
  assert.equal(fields['有效期—结束时间'], '2026-12-31');
  assert.equal(fields['是否折上折'], '是');
  assert.equal(fields['积分叠加使用'], '否');
  assert.equal(fields['领券等级限制'], '金；铜');
  assert.equal(fields['分享图片'].items[0].url, INNO_IMAGE_ORIGIN + '/a.jpg');
});

test('非法、重复或超量券号不发请求，漏券不读任何详情', async () => {
  for (const couponIds of [[], [''], ['A', 'A'], ['A&x=2'], [1], Array.from({length: 501}, (_, i) => String(i))]) {
    const source = client();
    await assert.rejects(collectCoupons({...source, ...couponTask, couponIds}), {code: 'INCOMPLETE_CAPTURE'});
    assert.equal(source.calls.length, 0);
  }
  const source = client(couponList(1, 'A', '?page=2&extra=PRIVATE'), couponList(2, 'C'));
  await assert.rejects(collectCoupons({...source, ...couponTask}), {code: 'INCOMPLETE_CAPTURE'});
  assert.deepEqual(source.calls.map(call => call.path), [bonus + '?from=pre', bonus + '?page=2']);
});

test('跨站、脚本、跳页、重复编号和分页变化都中止采集', async () => {
  const second = couponList(2, 'B');
  for (const next of ['https://example.invalid/?page=2', 'javascript:other()', '?page=3', '?page=2&page=2',
    '?page=2&from=other', '?page=2&act=other'])
    await assert.rejects(collectCoupons({...client(couponList(1, 'A', next)), ...couponTask}), {code: 'PAGINATION_ERROR'});
  for (const last of [couponList(2, 'A'), second.replace('page="2"', 'page="1"'),
    second.replace('page_size="1"', 'page_size="2"'), second.replace('<b>2</b>', '<b>3</b>')])
    await assert.rejects(collectCoupons({...client(couponList(1, 'A'), last), ...couponTask}), {code: 'PAGINATION_ERROR'});
});

test('详情拒绝错误券号、缺失隐藏域、非白名单图片，敏感控件不取值', () => {
  const form = couponForm('A');
  for (const html of [form.replace('type="hidden"', 'type="text"'), couponForm('B'),
    form.replace(INNO_IMAGE_ORIGIN, 'https://example.invalid'), form.replace('优惠券类型', '其它')])
    assert.throws(() => parseCouponDetailPage(parseHtml(html), 'A'));
  const doc = parseHtml(form);
  for (const el of doc.querySelectorAll('[value="PRIVATE"],[name=token]'))
    Object.defineProperty(el, 'value', {get() { assert.fail('读取了非业务字段'); }});
  assert.equal(parseCouponDetailPage(doc, 'A').fields['优惠券名称'], '冬季券');
});

const promotion = '/inno/promotion_rule.php';
const scope = {rule_id: '71', name: '冬季活动', kind: 'QUANTITY_DISCOUNT'};
const start = '2026-12-01 00:00:00', end = '2026-12-31 23:59:59';
function listing(page = 1, total = 1, rows = [['71', '商品数量']]) {
  return (page === 1 ? subject : '') + '<div id="listDiv"><input id=pageSize value=2>' +
    '<span id=totalRecords>' + total + '</span><span id=totalPages>' + Math.ceil(total / 2) + '</span>' +
    '<span id=pageCurrent>' + page + '</span><table>' + rows.map(([id, label]) =>
      '<tr><td>冬季活动</td><td>' + label + '</td><td>启用</td><td>' + start + '</td><td>' + end + '</td>' +
      '<td><a href="?act=edit&rule_id=' + id + '">编辑</a></td></tr>').join('') + '</table></div>';
}
const selected = '{"8":"8","9":"9"}';
function promotionForm(all = false) {
  return subject + '<form id=rule_form><input name=rule_type value=0><input name=rule_id value=71>' +
    '<input name=rule_name value=冬季活动><input name=condition_type value=2>' +
    '<input name=start_time value="' + start + '"><input name=end_time value="' + end + '">' +
    '<input type=checkbox name=" is_allow_point" value=1><input name="condition_number[4]" value=3>' +
    '<input type=checkbox name="gift_type[7][4][6]" value=6 checked><input name="gift_val[7][4][6]" value=8.50>' +
    '<input type=checkbox name="gift_type[7][4][8]" value=8><input name="gift_val[7][4][8]" value=PRIVATE>' +
    '<input name=token value=PRIVATE><input name=remark value=PRIVATE>' +
    '<input name=goods_ids value=\'' + (all ? '' : selected) + '\'>' +
    '<input type=radio name=is_all_goods value=0 ' + (all ? '' : 'checked') + '>' +
    '<input type=radio name=is_all_goods value=1 ' + (all ? 'checked' : '') + '></form>';
}

test('促销逐页校验总数、页大小、页码和唯一编号，仅列出两种可复查活动', async () => {
  const first = listing(1, 3, [['72', '商品金额'], ['70', '其它']]);
  const second = {error: 0, page_count: 2, content: listing(2, 3), filter: {
    page: 2, record_count: '3', page_count: 2, page_size: 2, start: 2, start_date: '', end_date: '',
  }};
  const source = client(first, second);
  const result = await listPromotions(source);
  assert.deepEqual(result.listing, {total: 3, pages: 2});
  assert.deepEqual(result.activities.map(item => [item.rule_id, item.kind]), [['72', 'AMOUNT_OFF'], ['71', scope.kind]]);
  assert.deepEqual(source.calls[1], {path: promotion + '?is_ajax=1', method: 'POST', body: {
    act: 'query', start_date: '', end_date: '', record_count: '3', page_size: '2',
    page: '2', page_count: '2', start: '0', init: '1',
  }});
  for (const change of [{page_count: 3}, {content: listing(2, 3, [['72', '商品数量']])},
    {content: second.content.replace('value=2', 'value=3')}, {filter: {...second.filter, page: 1}}])
    await assert.rejects(listPromotions(client(first, {...second, ...change})), {code: 'PAGINATION_ERROR'});
  await assert.rejects(listPromotions(client(first, '<input type=password>')), {code: 'LOGIN_REQUIRED'});
  await assert.rejects(listPromotions(client(first, {...second, content: '<b class=login_brand>其它</b>' + second.content})),
    {code: 'IDENTITY_MISMATCH'});
});

test('全部商品只读两次详情，保留积分原字段名与勾选的完整档位，忽略未选值', async () => {
  const detail = promotionForm(true);
  const source = client(listing(), detail, detail.replaceAll('PRIVATE', 'OTHER'));
  const result = await collectPromotion({...source, scope});
  const edit = promotion + '?act=edit&rule_id=71';
  assert.deepEqual(source.calls.map(call => call.path), [promotion, edit, edit]);
  assert.deepEqual(result.packet.before, result.packet.after);
  assert.equal(result.packet.selection, null);
  assert.equal(result.evidence, null);
  const fields = result.packet.before.fields;
  assert.equal(fields.find(el => el.name === ' is_allow_point').checked, false);
  assert.deepEqual(fields.filter(el => /^(condition_number|gift_)/.test(el.name)).map(el => el.value), ['3', '6', '8.50']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|OTHER|remark|token/);
});

test('活动范围不符不读详情，二次读取档位或主体变化不返回结果', async () => {
  for (const change of [{rule_id: '72'}, {name: '其它'}, {kind: 'AMOUNT_OFF'}])
    await assert.rejects(collectPromotion({...client(listing()), scope: {...scope, ...change}}), {code: 'PROMOTION_CHANGED'});
  const detail = promotionForm(true);
  for (const changed of [detail.replace('8.50', '8.49'), detail.replace('6 checked', '6'), detail.replace('冬季活动', '其它')])
    await assert.rejects(collectPromotion({...client(listing(), detail, changed), scope}), {code: 'PROMOTION_CHANGED'});
  await assert.rejects(collectPromotion({...client(listing(), detail, detail + subject), scope}), {code: 'IDENTITY_MISMATCH'});
});

function item(id, code) {
  return '<li><input type=checkbox name=rule_goods_id value=' + id + ' goods_id=' + id + ' checked>' +
    '<div class=cont>RAPIDO</div><p>货号：' + code + '</p></li>';
}
const selection = {error: 0, count: 2, goods_obj: selected, content: item('8', '0008') + item('9', 'rD9')};
const brands = subject + '<script>var optionsListJSON = \x60' + JSON.stringify(
  ['RAPIDO', 'BEANPOLE', 'BEANPOLE SPORT'].map((name, i) => ({goods_brand_id: String(190 + i), goods_brand_name: name}))
) + '\x60;</script>';
function evidence(brand, ...ids) {
  const filter = {goods_brand_id: brand, brand_id: 66, record_count: ids.length, page: 1, page_size: 15};
  const content = '<table>' + ids.map(id => '<tr><td><input name="checkboxes[]" value=' + id +
    '></td><td></td><td></td><td>' + (id === '8' ? '0008' : 'rD9') + '</td></tr>').join('') + '</table>';
  return {error: 0, filter, content};
}

test('指定商品只查原选品和四组目录统计，按编号和原样货号验证归属，不根据商品标题判定', async () => {
  const source = client(listing(), promotionForm(), selection, brands, evidence('0', '8', '9'),
    evidence('190', '8'), evidence('191'), evidence('192', '9'), promotionForm());
  const result = await collectPromotion({...source, scope});
  assert.deepEqual(source.calls[2], {path: promotion + '?act=goods_query', method: 'POST',
    body: {goods_ids: selected, keyword: '', show_select: '1'}});
  assert.equal(source.calls[3].path, '/inno/goods.php?act=list');
  for (const call of source.calls.slice(4, 8)) {
    assert.equal(call.path, '/inno/goods.php?is_ajax=1');
    assert.equal(call.method, 'POST');
    assert.equal(call.body.act, 'query');
    assert.equal(call.body.brand_id, '66');
    assert.equal(call.body.keyword, '0008,rD9');
  }
  assert.equal(result.packet.selection.rapido_titles, 2);
  assert.deepEqual(result.evidence.stats.map(stat => [stat.brand, stat.count]), [['0', 2], ['190', 1], ['191', 0], ['192', 1]]);
  assert.deepEqual(result.packet.before, result.packet.after);
});

test('指定商品重复、漏选、错号、品牌编号变更或统计矛盾均不出包', async () => {
  const capture = (...pages) => collectPromotion({...client(listing(), promotionForm(), ...pages), scope});
  for (const change of [{count: 1}, {goods_obj: '{"8":"8","8":"8","9":"9"}'}, {content: item('8', '0008')},
    {content: selection.content.replace(' checked', '')}, {content: selection.content.replace('rD9', '0008')}])
    await assert.rejects(capture({...selection, ...change}), {code: 'INCOMPLETE_CAPTURE'});
  await assert.rejects(capture(selection, brands.replace('190', '199')), {code: 'INCOMPLETE_CAPTURE'});
  await assert.rejects(capture(selection, brands, evidence('0', '8', '9'), evidence('190', '9'), evidence('191', '9')),
    {code: 'INCOMPLETE_CAPTURE'});
});

const namespace = 'rapido-review';
const request = {namespace, action: 'preflight'};

test('仅检查可选站点授权，按序跳过休眠、跳转、旧页签和无响应页签，选中首个就绪顶层窗口', async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const calls = [], tabs = [];
  let allowed = false;
  globalThis.chrome = {
    permissions: {contains: async options => {
      assert.deepEqual(options, {origins: [INNO_ORIGIN + '/*']});
      return allowed;
    }},
    tabs: {
      query: async options => {
        assert.ok(allowed);
        assert.deepEqual(options, {url: INNO_ORIGIN + '/*'});
        return tabs;
      },
      sendMessage: async (id, msg, frame) => {
        assert.deepEqual(frame, {frameId: 0});
        assert.equal(msg.namespace, namespace);
        calls.push([id, msg.action]);
        if (id === 3) throw Error('未注入');
        if (id === 4) return new Promise(() => {});
        if (msg.action === 'collectPromotion') throw Error('中断');
        return {ok: id >= 6};
      },
    },
  };
  assert.equal((await collector.handleMessage(request)).code, 'SITE_PERMISSION_REQUIRED');
  allowed = true;
  assert.equal((await collector.handleMessage(request)).code, 'MERCHANT_TAB_REQUIRED');
  tabs.push({id: 1, discarded: true}, {id: 2, pendingUrl: INNO_ORIGIN}, {id: 3});
  assert.equal((await collector.handleMessage(request)).code, 'MERCHANT_TAB_REFRESH_REQUIRED');
  assert.deepEqual(calls.splice(0), [[3, 'ping']]);
  tabs.push({id: 4}, {id: 5}, {id: 6}, {id: 7});
  assert.equal((await collector.handleMessage(request)).ok, true);
  assert.deepEqual(calls.splice(0), [[3, 'ping'], [4, 'ping'], [5, 'ping'], [6, 'ping'], [6, 'preflight']]);
  tabs.splice(0, 5);
  assert.equal((await collector.handleMessage({namespace, action: 'collectPromotion'})).code, 'MERCHANT_UNAVAILABLE');
  assert.deepEqual(calls, [[6, 'ping'], [6, 'collectPromotion']]);
});

test('打包脚本可复现，仅在指定顶层接收本扩展的消息，不改页面、不暴露函数或原始异常', async () => {
  const bundle = await readFile(new URL('../inno-content.js', import.meta.url), 'utf8');
  assert.equal(await renderContent(), bundle);
  assert.doesNotMatch(bundle, /^\s*(?:import|export)\b/m);
  const source = client(listing(), listing(), promotionForm(true), promotionForm(true),
    couponList(1, 'A'), couponList(2, 'B'), couponForm('B'), couponForm('A'));
  const doc = window.document;
  const original = doc.documentElement.outerHTML;
  function install(origin, top) {
    const page = {};
    page.top = top ? page : {};
    let listener;
    const runtime = {id: 'local', onMessage: {addListener(fn) { listener = fn; }}};
    const context = {chrome: {runtime}, window: page, document: doc, location: {origin}, URL, URLSearchParams,
      DOMParser: window.DOMParser, fetch: source.fetchImpl};
    const keys = Object.keys(context);
    runInNewContext(bundle, context);
    assert.deepEqual(Object.keys(context), keys);
    assert.deepEqual(Object.keys(page), ['top']);
    return listener;
  }
  assert.equal(install('https://example.invalid', true), undefined);
  assert.equal(install(INNO_ORIGIN, false), undefined);
  const listener = install(INNO_ORIGIN, true);
  assert.equal(listener(request, {id: 'different'}, assert.fail), false);
  assert.equal(listener(request, {id: 'local', tab: {id: 1}}, assert.fail), false);
  assert.equal(listener({...request, namespace: 'unknown'}, {id: 'local'}, assert.fail), false);
  const send = (action, payload) => new Promise(resolve => {
    assert.equal(listener({namespace, action, payload}, {id: 'local'}, resolve), true);
  });
  assert.equal((await send('ping')).ok, true);
  assert.equal((await send('preflight')).subject, '三星法绅');
  assert.equal((await send('unknown')).code, 'INVALID_ACTION');
  assert.equal(source.calls.length, 0);
  assert.equal((await send('listPromotions')).activities[0].rule_id, '71');
  assert.equal((await send('collectPromotion', {scope})).packet.before.subject, '三星法绅');
  assert.equal((await send('collectCoupons', {...couponTask, fetchImpl: 'PRIVATE'})).collection_complete, true);
  const failure = await send('listPromotions');
  assert.equal(failure.code, 'MERCHANT_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(failure), /意外访问|\.php|PRIVATE/);
  assert.equal(doc.documentElement.outerHTML, original);
});
