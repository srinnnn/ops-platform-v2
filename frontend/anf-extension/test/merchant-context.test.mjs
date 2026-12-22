import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {readMerchantContext} from '../extension/merchant-context.mjs';

const {JSDOM} = createRequire(new URL('../../frontend/package.json', import.meta.url))('jsdom');
const wrong = {status: 'wrong'};
const page = {status: 'page'};
const identified = identity => ({status: 'identified', identity});
const mini = 'https://weisas-admin.baozun.com/newframe/#/commodity/';
const wechat = 'https://store.weixin.qq.com/shop/goods/list';
const seller = 'https://qn.taobao.com/home.htm/coupon?defaultTab=itemCouponList';
const oms = 'https://oms4.baozun.com/promotion/promotion-gift-list?target=tail';
const work = 'https://work.taobao.com/';
const coupon = 'https://innoadmin.innourl.cn/inno/bonus.php';
const weimob = 'https://master.weimob.com/bos/products/home/';

// Chrome serializes func without its module. Execute a fresh copy without any network,
// storage or extension globals, and verify that the document stays unchanged.
function check(brand, url, html, expected, origin = new URL(url).origin) {
  const {window} = new JSDOM(html, {url});
  try {
    const {document, location, HTMLElement} = window;
    HTMLElement.prototype.checkVisibility = function () {
      return !this.closest('[hidden],[style="display:none"],[style="opacity:0"]');
    };
    Object.defineProperty(HTMLElement.prototype, 'innerText', {get() { return this.textContent; }});
    Object.defineProperty(document, 'cookie', {get() { assert.fail('禁止读取登录信息'); }});
    const before = document.documentElement.outerHTML;
    const value = runInNewContext('(' + readMerchantContext.toString() + ')(brand, origin)',
      {brand, origin, document, location, URLSearchParams});
    assert.deepEqual(structuredClone(value), expected);
    assert.equal(document.documentElement.outerHTML, before);
    assert.equal(location.href, url);
  } finally {
    window.close();
  }
}

function mall(name) {
  return '<title>' + name + '-智慧商城</title><header>' + name + ' 智慧商城 退出</header>';
}
test('智慧商城须同时核实品牌、页面、标题和唯一可见页头', () => {
  for (const brand of ['bape', 'aape', 'rituals']) {
    const name = brand.toUpperCase() + '微信小程序旗舰店';
    check(brand, mini + 'price?tab=1', mall(name), identified(name));
    check(brand, mini + 'commoditylibrary', mall(name), identified(name));
    check(brand, mini + 'price', mall(name) + '<header>另一家 智慧商城</header>', page);
    check(brand, mini + 'prices', mall(name), wrong);
    check(brand, mini + 'price', mall(name).replace('<header>', '<header hidden>'), page);
  }
  check('aape', mini + 'price', mall('BAPE'), wrong);
  check('bape', mini + 'price', mall('AAPE'), wrong);
  check('bape', mini + 'price', '<title>BAPE-智慧商城</title><header><menu>BAPE 智慧商城</menu></header>', page);
  check('rituals', mini + 'price', mall('BAPE').replace('BAPE-', 'Rituals-'), page);
  check('bape', mini + 'price', mall('BAPE 账号示例'), page);
  check('bape', mini + 'price', mall('BAPE 13800000000'), page);
  check('bape', mini + 'price', mall('BAPE') + '<div> 安全验证 </div>', wrong);
  check('bape', mini + 'price', mall('BAPE') + '<input type="password">', wrong);
  check('rituals', wechat, '<header data-shop-id="987">Rituals</header>', page);
  check('bape', wechat, mall('BAPE'), wrong);
});

test('碧柔只认渠道对应的当前店铺，菜单、提醒、隐藏或冲突店铺都不能冒充', () => {
  const active = '<header><span aria-label="当前店铺">碧柔官方旗舰店</span></header>';
  check('biore', seller, active, identified('碧柔官方旗舰店'));
  check('biore', oms, '<div role="banner"><span data-current-shop>碧柔天猫官方旗舰店（新）</span></div>',
    identified('碧柔天猫官方旗舰店（新）'));
  check('biore', oms, active, wrong);
  check('biore', seller, active + active, page);
  for (const attr of ['hidden', 'aria-hidden="true"', 'role="option"', 'role="alert"', 'style="opacity:0"']) {
    check('biore', seller, '<div ' + attr + '>' + active + '</div>', page);
  }
  check('biore', seller, '<header><ul><li class="current-shop-name">碧柔官方旗舰店</li></ul></header>', page);
  check('biore', seller, '<header><span class="current-shop-name">其他店</span></header>', wrong);
});

test('千牛只返回唯一可见的数字店铺编号，不回传账户、链接或页面内容', () => {
  const active = '<header data-shop-id="901">账户示例</header>';
  check('nespresso', work + '?private=ignored', active, identified('901'));
  check('nespresso', 'https://myseller.taobao.com/', '<body data-shop-id="901">' + active, identified('901'));
  check('nespresso', work, active + '<div data-current-shop-id="902"></div>', page);
  check('nespresso', work, '<header data-shop-id="901" data-current-shop-id="902"></header>', page);
  check('nespresso', work, '<header><nav data-shop-id="901"></nav></header>', page);
  for (const id of ['0', '1'.repeat(31), 'https://example.invalid', 'user@example.invalid', '123abc']) {
    check('nespresso', work, '<header data-shop-id="' + id + '"></header>', page);
  }
  check('nespresso', work + 'login', active, wrong);
});

test('优惠券的商家主体、微盟业务表格只能说明找到了页面', () => {
  const subject = '<div class="login_brand">三星法绅</div><header data-shop-id="901"></header>';
  check('rapido', coupon + '?from=pre', subject, page);
  const list = 'https://innoadmin.innourl.cn/inno/promotion_rule.php';
  check('rapido', list, subject, page);
  check('rapido', list + '?act=edit&rule_id=1', subject, wrong);
  check('rapido', list, subject + subject, wrong);
  check('rapido', list, subject.replace('三星法绅', '其他主体'), wrong);
  check('rapido', list, subject + '<input type="password">', wrong);
  check('rapido', coupon + '?act=edit&type_id=101', subject, page);
  check('rapido', coupon + '?act=list&act=edit', subject, wrong);
  check('rapido', coupon + '?act=save', subject, wrong);
  check('rapido', coupon + '?act=edit', subject, wrong);
  check('rapido', coupon, subject + subject, wrong);
  check('rapido', coupon, subject.replace('三星法绅', '其他主体'), wrong);
  for (const fields of [['优惠券名称', '优惠券ID', '操作'], ['任务名称', '状态', '操作'], ['已选商品', '价格']]) {
    check('columbia', weimob, '<table><thead><tr><th>' + fields.join('</th><th>') + '</th></tr></thead></table>', page);
  }
  check('columbia', weimob, '<header data-shop-id="901">任务名称 状态 操作</header>', wrong);
});

test('不接受跨渠道跳转、伪造域名、未授权协议、错误路径或未知品牌', () => {
  check('rituals', wechat, '', wrong, new URL(mini).origin);
  check('biore', seller, '', wrong, new URL(oms).origin);
  check('biore', seller.replace('https:', 'http:'), '', wrong);
  check('biore', seller.replace('.com/', '.com.invalid/'), '', wrong);
  check('rituals', wechat + '/edit', '', wrong);
  check('other', mini + 'price', mall('BAPE'), wrong);
  check('bape', mini + 'price', mall('BAPE'), wrong, null);
});
