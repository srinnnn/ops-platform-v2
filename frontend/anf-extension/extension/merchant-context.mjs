// Injected by value into the isolated world. An observed shop still needs
// comparison with the task's registered shop before any collection can start.
export function readMerchantContext(brand, expectedOrigin) {
  const wrong = {status: 'wrong'};
  const page = {status: 'page'};
  const identified = identity => ({status: 'identified', identity});
  const {origin, pathname, hash, search} = location;
  if (origin !== expectedOrigin) return wrong;
  const visible = node => !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  const nodes = selector => [...document.querySelectorAll(selector)].filter(visible);
  const options = 'nav,menu,ul,ol,table,input,select,textarea,[role="menu"],[role="menuitem"],' +
    '[role="listbox"],[role="option"],[role="alert"],[role="status"]';
  const current = selector => nodes(selector).filter(node => !node.closest(options));

  if (!document.body || /(?:^|\/)(?:login|passport|security|captcha|auth)(?:[./?#]|$)/i.test(pathname + hash) ||
      nodes('input[type="password"],input[autocomplete="one-time-code"]').length) return wrong;

  if (brand === 'rituals' && origin === 'https://store.weixin.qq.com') {
    // The active WeChat shop requires a separate session lookup, outside this DOM check.
    return pathname === '/shop/goods/list' ? page : wrong;
  }
  if (['bape', 'aape', 'rituals'].includes(brand) && origin === 'https://weisas-admin.baozun.com') {
    if (pathname !== '/newframe/' || !/^#\/commodity\/(?:price|commoditylibrary)(?:\?|$)/.test(hash) ||
        /(?:^|\s)(?:欢迎登录|安全验证)(?:\s|$)/.test(document.body.innerText)) return wrong;
    const headers = nodes('header');
    const name = document.title.match(/^([A-Za-z ®（）()·\p{Script=Han}]{1,48})-智慧商城$/u)?.[1];
    if (!name || headers.length !== 1 || name.trim() !== name) return page;
    if ([...headers[0].querySelectorAll(options)].some(node => visible(node) && node.innerText?.includes('智慧商城'))) return page;
    const heading = ' ' + headers[0].innerText.replace(/\s+/gu, ' ') + ' ';
    if (heading.split('智慧商城').length !== 2 || !heading.includes(' ' + name + ' 智慧商城 ')) return page;
    // The three brands share this host. Never echo arbitrary names from the title.
    const label = name.replace(/(?:官方|旗舰店|专卖店|商城|中国|微信|小程序|小店|店铺|店|[®（）()· ])/gu, '').toLowerCase();
    if (!['bape', 'aape', 'rituals'].includes(label)) return page;
    return label === brand ? identified(name) : wrong;
  }
  if (brand === 'biore') {
    const seller = origin === 'https://qn.taobao.com' && pathname === '/home.htm/coupon';
    const oms = origin === 'https://oms4.baozun.com' && pathname === '/promotion/promotion-gift-list';
    if (!seller && !oms) return wrong;
    const shops = current(':is(header,[role="banner"]) :is([aria-label="当前店铺"],[data-current-shop],.current-shop-name)');
    if (shops.length !== 1) return page;
    const expected = seller ? '碧柔官方旗舰店' : '碧柔天猫官方旗舰店（新）';
    return shops[0].innerText.trim() === expected ? identified(expected) : wrong;
  }
  if (brand === 'nespresso' && ['https://work.taobao.com', 'https://myseller.taobao.com'].includes(origin)) {
    const shops = current('header[data-shop-id],header [data-shop-id],[data-current-shop-id],body[data-shop-id]');
    const ids = new Set(shops.flatMap(node =>
      [node.dataset.currentShopId, node.dataset.shopId].filter(value => value !== undefined)));
    const [id] = ids;
    if (ids.size === 1 && /^[1-9]\d{0,29}$/.test(id)) return identified(id);
    return shops.length || nodes('header,[role="banner"]').length ? page : wrong;
  }
  if (brand === 'rapido' && origin === 'https://innoadmin.innourl.cn' && pathname === '/inno/promotion_rule.php') {
    const subjects = nodes('.login_brand');
    return !search && !hash && subjects.length === 1 && subjects[0].innerText.trim() === '三星法绅' ? page : wrong;
  }
  if (brand === 'rapido' && origin === 'https://innoadmin.innourl.cn' && pathname === '/inno/bonus.php') {
    const query = new URLSearchParams(search);
    const actions = query.getAll('act');
    const subjects = nodes('.login_brand');
    // The coupon backend shows a merchant, never the currently selected shop.
    if (actions.length > 1 || !['', 'list', 'edit'].includes(actions[0] || '') ||
        query.getAll('type_id').length > 1 || (actions[0] === 'edit' && !query.get('type_id')) ||
        subjects.length !== 1 ||
        subjects[0].innerText.trim() !== '三星法绅') return wrong;
    return page;
  }
  if (brand === 'columbia' && origin === 'https://master.weimob.com') {
    if (nodes('#klein-form_title').length===1 && nodes('#klein-form_chatMsg [contenteditable]').length===1) {
      const query = new URLSearchParams(search);
      return query.getAll('preview').length===1 && query.get('preview')==='true' &&
        query.getAll('id').length===1 && query.get('id')?.trim() ? page : wrong;
    }
    const tables = nodes('table');
    const known = [['优惠券名称', '优惠券ID', '操作'], ['已选商品', '价格'], ['任务名称', '状态', '操作']];
    for (const table of tables) {
      const fields = [...table.querySelectorAll(':scope > thead > tr > th')].filter(visible)
        .map(cell => cell.innerText.replace(/\s+/gu, ''));
      if (known.some(required => required.every(field => fields.includes(field)))) return page;
    }
  }
  return wrong;
}
