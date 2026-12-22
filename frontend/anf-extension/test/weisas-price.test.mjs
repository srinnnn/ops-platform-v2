import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {collectWeisasPrice, inspectWeisasPrices} from '../extension/weisas-price.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const origin = 'https://weisas-admin.baozun.com';
const url = origin + '/newframe/#/commodity/price';
const name = brand => brand.toUpperCase() + '微信小程序旗舰店';
function task(brand) {
  return {
    tool: brand, brand: brand.toUpperCase(), application_id: 'p4-' + brand + '-price-verification',
    operation: 'price_review', task_id: 'synthetic', execution_id: 'run1', employee_id: 'owner', standard_sha256: 'a'.repeat(64),
    store_name: name(brand), shop_id: brand === 'bape' ? '22' : '41',
    brand_id: brand === 'bape' ? 'b3fcfcc319ba669fae2a92780cc62601' : 'c'.repeat(32)
  };
}
const row = (suffix = '01', price = '￥ 19.90', item = '000ABCDEFGHIJ', id = '123') =>
  '<tr><td>' + item + '</td><td>' + id + '</td><td>' + item + suffix + '</td><td>789' + suffix +
  '</td><td>PRIVATE</td><td>' + price + '</td><td>125.00</td></tr>';
function page({brand = 'bape', store = name(brand), shop = task(brand).shop_id, rows = row(), total = 1,
  index = 1, more = false} = {}) {
  const fields = ['skuCode', 'skuId', 'skuStatus', 'itemCode', 'itemId', 'itemName', 'type'].map(id =>
    '<div class="ant-form-item"><input id="' + id + '">' +
    (id === 'type' ? '<span class="ant-select-selection-item">全部</span>' : '') + '</div>').join('');
  return '<title>' + store + '-智慧商城</title><header data-shop-id="' + shop + '">' + store +
    ' 智慧商城 个人中心</header><main><form>' + fields + '<button>重置</button></form>' +
    '<button>导出</button><table><thead><tr><th>商品编码</th><th>商品ID</th><th>SKU编码</th>' +
    '<th>SKU ID</th><th>备注</th><th>销售价（元）</th><th>吊牌价</th></tr></thead><tbody>' + rows +
    '</tbody></table><ul class="ant-pagination"><li class="ant-pagination-total-text">共 ' + total +
    ' 条</li><li class="ant-pagination-item-active">' + index + '</li><li class="ant-pagination-next' +
    (more ? '' : ' ant-pagination-disabled') + '" title="下一页"><button type="button" aria-label="next page">' +
    '<span></span></button></li></ul></main>';
}
const first = page({total: 2, more: true});
const last = page({total: 2, rows: row('02'), index: 2});

function fixture({brand = 'bape', pages = [page({brand})], activeUrl = url, before, checkpoint} = {}) {
  const original = {id: 9, active: true, status: 'complete', url: activeUrl};
  const tabs = new Map([[original.id, original]]);
  const state = {tabs, calls: 0, clicks: 0, allowed: true, created: 0, closed: 0, controller: new AbortController()};
  const browser = {
    permissions: {async contains(value) {
      assert.deepEqual(value, {permissions: ['scripting'], origins: [origin + '/*']});
      return state.allowed;
    }},
    tabs: {
      async get(id) { return tabs.get(id); },
      async query(filter) {
        if (filter.active) {
          assert.deepEqual(filter, {active: true, currentWindow: true});
          return [original];
        }
        return [...tabs.values()];
      },
      async create(value) {
        assert.deepEqual(value, {active: false, url});
        state.created++;
        const tab = {id: 42, url, active: false, status: 'complete'};
        tabs.set(42, tab);
        return tab;
      },
      async remove(id) {
        assert.equal(id, 42);
        if (state.cannotClose) throw Error('busy');
        tabs.delete(id);
        state.closed++;
      }
    },
    scripting: {async executeScript({func, args, world, target}) {
      state.calls++;
      assert.equal(world, 'ISOLATED');
      assert.equal(target.tabId, state.created ? 42 : 9);
      if (state.calls === 1) assert.deepEqual(target.frameIds, [0]);
      else assert.deepEqual(target.documentIds, ['doc']);
      const tab = tabs.get(target.tabId);
      const {window} = new JSDOM(pages[state.clicks], {url: tab.url, pretendToBeVisual: true});
      try {
        const {document, location, HTMLElement} = window;
        Object.defineProperty(document, 'cookie', {get() { assert.fail('不读取凭据'); }});
        Object.defineProperty(HTMLElement.prototype, 'innerText', {get() { return this.textContent; }});
        HTMLElement.prototype.checkVisibility = function () {
          return !this.closest('[hidden],[style="display:none"],[style="opacity:0"]');
        };
        HTMLElement.prototype.click = function () {
          state.clicks++;
          assert.equal(this, document.querySelector('.ant-pagination-next[title="下一页"] > button[type="button"]'));
        };
        before?.(state, document, tab);
        const originalHtml = document.documentElement.outerHTML;
        const result = runInNewContext('(' + func.toString() + ')(...args)', {args, location, document, URLSearchParams});
        assert.equal(document.documentElement.outerHTML, originalHtml);
        return [{documentId: state.documentId || 'doc', frameId: 0, result: structuredClone(result)}];
      } finally { window.close(); }
    }}
  };
  const opts = {browser, signal: state.controller.signal, checkpoint: async scope => checkpoint ? checkpoint(state, scope) : true};
  state.preview = storeName => inspectWeisasPrices({...opts, brand, storeName});
  state.collect = change => {
    state.context = {...task(brand), ...change};
    return collectWeisasPrice({...opts, context: state.context});
  };
  return state;
}

for (const brand of ['bape', 'aape', 'rituals']) {
  test(brand + ' 在已授权的当前页逐页核价，保留原编码和销售价精度', async () => {
    const f = fixture({brand, pages: [page({brand, rows: row() + row('02', '0.00'), total: 3, more: true}),
      page({brand, index: 2, rows: row('03', '¥9'), total: 3})]});
    assert.deepEqual(await f.preview(), {store_name: name(brand), total: 3,
      records: ['19.90', '0.00', '9'].map((sale_price, i) => ({
        item_code: '000ABCDEFGHIJ', item_id: '123', sku_code: '000ABCDEFGHIJ0' + (i + 1),
        sku_id: '7890' + (i + 1), sale_price
      }))});
    assert.equal(f.clicks, 1);
    assert.equal(f.created + f.closed, 0);
  });

  if (brand === 'rituals') {
    test('Rituals 仅限小程序当前店销售价预览，拒绝微信小店、串店和任务接单', async () => {
      const f=fixture({brand});
      await assert.rejects(f.collect(), {code:'WEISAS_SCOPE'});
      assert.equal(f.created,0);
      await assert.rejects(f.preview(name('bape')), {code:'WEISAS_IDENTITY'});
      await assert.rejects(fixture({brand,activeUrl:'https://store.weixin.qq.com/shop/goods/list'}).preview(), {code:'WEISAS_PAGE'});
    });
    continue;
  }
  test(brand + ' 任务仅关自建页，缺原店、错品牌或错误绑定均拒绝', async () => {
    const f = fixture({brand});
    assert.deepEqual(await f.collect(), {closed: true, packet: {
      ...task(brand), collection_complete: true, total: 1,
      records: [{item_code: '000ABCDEFGHIJ', item_id: '123', sku_code: '000ABCDEFGHIJ01', sku_id: '78901', sale_price: '19.90'}]
    }});
    assert.equal(f.closed, 1);
    assert.equal(f.tabs.size, 1);
    assert.ok(f.tabs.has(9));
    const other = task(brand === 'bape' ? 'aape' : 'bape');
    for (const change of [{store_name: undefined}, {brand_id: other.brand_id}, {shop_id: other.shop_id},
      {operation: 'coupon'}, {application_id: other.application_id}, {execution_id: ''}, {employee_id: ''}])
      await assert.rejects(f.collect(change), {code: 'WEISAS_SCOPE'});
    assert.equal(f.created, 1);
    const mismatched = fixture({brand});
    await assert.rejects(mismatched.collect({store_name: brand.toUpperCase() + '旗舰店'}), {code: 'WEISAS_IDENTITY'});
    assert.equal(mismatched.closed, 1);
    const wrong = fixture({brand, pages: [page({brand, shop: '557'})]});
    await assert.rejects(wrong.collect(), {code: 'WEISAS_IDENTITY'});
    assert.equal(wrong.closed, 1);
  });
  test(brand + ' 任务必须核实当前店号，不能凭同名页或菜单里的店号认店', async () => {
    const base = page({brand}).replace(/ data-shop-id="\d+"/, '');
    for (const html of [base, base.replace('</header>', '<nav data-shop-id="' + task(brand).shop_id + '"></nav></header>')]) {
      const f = fixture({brand, pages: [html]});
      await assert.rejects(f.collect(), {code: 'WEISAS_IDENTITY'});
      assert.equal(f.closed, 1);
      assert.equal(f.clicks, 0);
    }
  });
}

test('Rituals 允许独立的 6 至 12 位数字规格编码，保留前导零，其他品牌仍核对前缀', async () => {
  const rows = row().replace('000ABCDEFGHIJ01', '00981234');
  const price = await fixture({brand:'rituals',pages:[page({brand:'rituals',rows})]}).preview();
  assert.equal(price.records[0].sku_code, '00981234');
  for (const brand of ['bape','aape'])
    await assert.rejects(fixture({brand,pages:[page({brand,rows})]}).preview(), {code:'WEISAS_INCOMPLETE'});
  for (const bad of ['01234','1234567890123','1234a5'])
    await assert.rejects(fixture({brand:'rituals',pages:[page({brand:'rituals',rows:rows.replace('00981234',bad)})]}).preview(),
      {code:'WEISAS_INCOMPLETE'});
});

test('原单、执行、员工、原表每次核实，撤销、无法确认或关闭时换人均不交付', async () => {
  const bound = fixture({checkpoint(_, scope) {
    assert.deepEqual(scope,task('bape'));
    return true;
  }});
  await bound.collect({extra:'not forwarded'});
  for (const denied of [false, undefined, null]) {
    const f = fixture({pages:[first,last], checkpoint:s => s.calls === 2 ? denied : true});
    await assert.rejects(f.collect(), {code:'WEISAS_CHECKPOINT'});
    assert.equal(f.clicks, 0);
    assert.equal(f.closed, 1);
  }
  for (const key of ['employee_id','execution_id','task_id','shop_id','standard_sha256']) {
    const f = fixture({checkpoint(s) {
      if (s.closed) s.context[key]='different';
      return true;
    }});
    await assert.rejects(f.collect(), {code:'WEISAS_CHECKPOINT'});
    assert.equal(f.closed, 1);
  }
  const preview = fixture({pages:[first,last], checkpoint:s => s.calls < 2});
  await assert.rejects(preview.preview(), {code:'WEISAS_CHECKPOINT'});
  assert.equal(preview.clicks, 0);
});

test('页面在确认前或翻页后切换操作人应立即停止，不把操作人标识带出页面', async () => {
  for (const changeAt of [3,4]) {
    const f = fixture({pages:[first,last],before(s,document) {
      document.querySelector('header').dataset.operatorId = s.calls < changeAt ? '218' : '219';
    }});
    await assert.rejects(f.collect(), {code:'WEISAS_IDENTITY'});
    assert.equal(f.clicks, changeAt === 3 ? 0 : 1);
    assert.equal(f.closed, 1);
  }
  const f = fixture({before(_,document) { document.querySelector('header').dataset.operatorId = '219'; }});
  assert.equal(JSON.stringify(await f.collect()).includes('219'), false);
});

test('拒绝其他地址、登录中、店铺提示歧义及核验后切店', async () => {
  for (const activeUrl of [url + '?filter=all', url + 's', url.replace('price', 'commoditylibrary'),
    url.replace('weisas-admin', 'other'), url.replace('https:', 'http:')]) {
    const f = fixture({activeUrl});
    await assert.rejects(f.preview(), {code: 'WEISAS_PAGE'});
    assert.equal(f.calls, 0);
  }
  for (const html of [page({brand: 'aape'}), page({shop: '41'}), page() + '<input type="password">', page() + '<header>第二家店</header>',
    page().replace('</header>', '<nav>BAPE 智慧商城</nav></header>'),
    page().replace('BAPE', 'AAPE'), page() + '<div data-current-shop-id="9"></div>']) {
    await assert.rejects(fixture({pages: [html]}).preview(), {code: 'WEISAS_IDENTITY'});
  }
  await assert.rejects(fixture().preview('BAPE旗舰店'), {code: 'WEISAS_IDENTITY'});
  await assert.rejects(fixture({brand: 'aape', pages: [page({brand: 'aape', shop: '22'})]}).preview(), {code: 'WEISAS_IDENTITY'});
  const f = fixture({pages: [first, last], before(state, document) {
    if (state.calls === 3) document.title = '另一店-智慧商城';
  }});
  await assert.rejects(f.preview(), {code: 'WEISAS_IDENTITY'});
  assert.equal(f.clicks, 0);
});

test('不重置筛选，不猜测列、金额和不完整的商品编号', async () => {
  for (const html of [page().replace('全部', '促销'), page().replace('id="skuId"', 'id="skuId" value="123"'),
    page().replace('id="skuId"', 'id="skuCode"'), page().replace('</form>', '<input type="hidden"></form>')])
    await assert.rejects(fixture({pages: [html]}).preview(), {code: 'WEISAS_FILTERS'});
  for (const html of [page().replace('销售价（元）', '吊牌价'), page().replace('吊牌价', '销售价'),
    page().replace('商品ID', '商品名称'), page().replace('<table>', '<table></table><table>'),
    page().replace('000ABCDEFGHIJ01', 'B01'), page().replace('78901', '789...'), page({rows: ''}),
    page({rows: row('01', '19.90 / 100')}), page({rows: row('01', '1.333')}), page({rows: row('01', '—')})])
    await assert.rejects(fixture({pages: [html]}).preview(), {code: 'WEISAS_INCOMPLETE'});
});

test('页码、总数、操作或下一页按钮不明确时不点击', async () => {
  for (const html of [first.replace('共 2 条', '共 22 页'), first.replace('共 2 条', '共 1 条'),
    first.replace('title="下一页"', 'title="导出"'), first.replace('next page', '导出'),
    first.replace('type="button"', 'type="submit"'), first.replace('<span></span>', '导出'),
    first.replace('</button></li>', '</button><button type="button">下一页</button></li>'),
    first.replace('<button type="button"', '<a href="/download"><button type="button"'),
    last, page({total: 2})]) {
    const f = fixture({pages: [html]});
    await assert.rejects(f.preview(), {code: 'WEISAS_PAGINATION'});
    assert.equal(f.clicks, 0);
  }
});

test('拒绝跨页混店、重号、商品对应关系或总数变化，不能交付半份数据', async () => {
  for (const [html, reason] of [
    [last.replace('data-shop-id="22"', 'data-shop-id="33"'), 'IDENTITY'],
    [last.replace('共 2 条', '共 3 条'), 'PAGINATION'],
    [last.replace('78902', '78901'), 'INCOMPLETE'],
    [last.replace('000ABCDEFGHIJ02', '000ABCDEFGHIJ01'), 'INCOMPLETE'],
    [last.replace('123', '999'), 'INCOMPLETE'],
    [last.replaceAll('000ABCDEFGHIJ', 'ABC'), 'INCOMPLETE']
  ]) {
    const f = fixture({pages: [first, html]});
    await assert.rejects(f.preview(), {code: 'WEISAS_' + reason});
    assert.equal(f.clicks, 1);
  }
});

test('翻页前校验身份、授权、登记和原页签，撤回后立即停读', async () => {
  const revoked = fixture({pages: [first, last], checkpoint(s) { if (s.calls === 2) s.allowed = false; }});
  await assert.rejects(revoked.preview(), {code: 'WEISAS_PERMISSION'});
  const expired = fixture({pages: [first, last], checkpoint(s) { if (s.calls === 2) throw Error('expired'); return true; }});
  await assert.rejects(expired.collect(), {code: 'WEISAS_CHECKPOINT'});
  assert.equal(expired.closed, 1);
  const stopped = fixture({pages: [first, last], checkpoint(s) { if (s.calls === 2) s.controller.abort(); }});
  await assert.rejects(stopped.preview(), {code: 'WEISAS_ABORTED'});
  const changed = fixture({before(s) { if (s.calls === 2) s.documentId = 'other'; }});
  await assert.rejects(changed.preview(), {code: 'WEISAS_PAGE'});
  const switched = fixture({before(s, _, tab) { if (s.calls === 2) tab.active = false; }});
  await assert.rejects(switched.preview(), {code: 'WEISAS_PAGE'});
  for (const f of [revoked, expired, stopped, changed, switched]) assert.equal(f.clicks, 0);
  const busy = fixture();
  busy.cannotClose = true;
  await assert.rejects(busy.collect(), {code: 'WEISAS_CLOSE', closed: false});
});
