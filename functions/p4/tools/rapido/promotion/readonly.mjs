// Runs in the operator's authenticated merchant origin only. No form submission,
// arbitrary URL, executable response, caller-provided product ID or session export.
import {registrationFor} from './registration.mjs';

export async function readRegistered(page, target) {
  const registration = registrationFor(target);
  if (!registration || Object.keys(target).length !== 5)
    throw new Error('此活动未登记，未读取商家。');
  if (await page.url() !== 'https://innoadmin.innourl.cn/inno/promotion_rule.php')
    throw new Error('请先核对商家登录和活动列表。');
  await page.cdp('Network.enable',{maxPostDataSize:0});
  return page.evaluate(capturePromotion,registration.scope);
}

async function capturePromotion(scope) {
  const root = '/inno/promotion_rule.php';
  const check = (ok, message = '商家页面与已核定的活动范围不符，已停止读取。') => {
    if (!ok) throw new Error(message);
  };
  check(location.origin === 'https://innoadmin.innourl.cn' && location.pathname === root &&
    !location.search && !location.hash && window.top === window.self);
  const idPattern = /^[1-9][0-9]{0,18}$/;
  check(scope && Object.keys(scope).sort().join() === 'ends_at,kind,name,rule_id,starts_at' &&
    Object.values(scope).every(value => typeof value === 'string' && value && value.trim() === value) &&
    idPattern.test(scope.rule_id) && ['AMOUNT_OFF','QUANTITY_DISCOUNT'].includes(scope.kind));
  const subject = dom => {
    const headers = dom.querySelectorAll('.login_brand');
    check(headers.length === 1 && headers[0].textContent.trim() === '三星法绅',
      '未核实商家主体。请核对当前登录的商家账号。');
    return headers[0].textContent.trim();
  };
  subject(document);
  const listing = [...document.querySelectorAll('tr')].filter(row => {
    const cells = [...row.cells].map(cell => cell.textContent.trim());
    return cells[0] === scope.name && cells[3] === scope.starts_at && cells[4] === scope.ends_at;
  });
  check(listing.length === 1 && listing[0].querySelectorAll('a[href="?act=edit&rule_id=' + scope.rule_id + '"]').length === 1,
    '当前列表没有唯一匹配的已指定活动，请核对活动信息。');
  // Template contents stay inert, including embedded scripts and image URLs.
  const parse = text => {
    const template = document.createElement('template');
    template.innerHTML = text;
    return template.content;
  };
  const read = async (url, init) => {
    const response = await fetch(url, {...init, mode:'same-origin', credentials:'same-origin',
      cache:'no-store', redirect:'error', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(30000)});
    check(response.status === 200 && !response.redirected && response.url === location.origin + url,
      '未取得商家查询结果，请检查登录状态。');
    return response;
  };
  const detailPath = root + '?act=edit&rule_id=' + scope.rule_id;
  async function detail() {
    const response = await read(detailPath, {method:'GET'});
    const dom = parse(await response.text());
    const account = subject(dom);
    const forms = dom.querySelectorAll('form#rule_form');
    check(forms.length === 1);
    const elements = [...forms[0].elements];
    const controls = elements.filter(el => el.name && !['cat_id','vcat_id','is_on_sale','brandname',
      'keyword','rule_goods_id','rule_nick_name','activity_name','remark','rule_remark'].includes(el.name));
    const one = name => {
      const items = controls.filter(el => el.name === name);
      check(items.length === 1);
      return items[0].value;
    };
    check(one('act') === 'update' && one('rule_type') === '0' && one('rule_id') === scope.rule_id &&
      one('rule_name') === scope.name && one('start_time') === scope.starts_at && one('end_time') === scope.ends_at &&
      one('condition_type') === (scope.kind === 'AMOUNT_OFF' ? '1' : '2'));
    const choices = controls.filter(el => el.name === 'is_all_goods');
    check(choices.length === 2 && choices.every(el => el.type === 'radio') &&
      choices.filter(el => el.checked).length === 1 && choices.map(el=>el.value).sort().join() === '0,1');
    const active = new Set(controls.filter(el => el.name.startsWith('gift_type[') && el.checked)
      .map(el => el.name.replace('gift_type[','gift_val[')));
    check(active.size > 0);
    const bools = ['is_enable','is_limit','is_allow_coupon',' is_allow_point','is_allow_cashcoupon',
      'restore_market_price','is_allow_redpack','is_allow_balance','user_rank[]'];
    const fields = [];
    for (const el of controls) {
      const name = el.name;
      if (name.startsWith('gift_type[') && el.type === 'checkbox' && !el.checked) continue;
      if (name.startsWith('gift_val[') && !active.has(name)) continue;
      if (name.startsWith('gift_nums[') && !el.value) continue;
      const checkbox = bools.includes(name) || name.startsWith('gift_type[');
      if (checkbox) check(el.type === 'checkbox');
      else check(name === 'is_all_goods' || ['act','rule_id','rule_type','condition_type','rule_name','start_time',
        'end_time','time_type','valid_start_time','valid_end_time','limit_weekdays','limit_days','goods_ids'].includes(name)
        || /^condition_number\[[1-9]\d*\]$/.test(name) || active.has(name),
        '存在无法识别的商家规则或排除项，已停止读取。');
      check(!el.disabled);
      fields.push({name,value:el.value,checked:checkbox || name === 'is_all_goods' ? el.checked : null});
    }
    return {subject:account,fields};
  }
  const before = await detail();
  const selected = before.fields.some(el => el.name === 'is_all_goods' && el.checked && el.value === '0');
  let selection = null;
  if (selected) {
    const ids = before.fields.filter(el => el.name === 'goods_ids');
    check(ids.length === 1);
    const raw = ids[0].value;
    const entries = Object.entries(JSON.parse(raw));
    check(entries.length > 0 && entries.every(([key,value]) => idPattern.test(key) && key === value) &&
      entries.length === raw.split(':').length - 1, '已选商品编号不完整，已停止读取。');
    // This query returns the selected list. The body deliberately contains
    // only the unchanged selection from this detail and the two lookup fields.
    const response = await read(root + '?act=goods_query', {method:'POST',
      body:new URLSearchParams({goods_ids:raw, keyword:'', show_select:'1'})});
    const data = await response.json();
    check(data.error === 0 && Number.isSafeInteger(data.count) && typeof data.goods_obj === 'string' &&
      typeof data.content === 'string' && Object.keys(data).every(k=>['error','message','content','count','goods_obj'].includes(k)),
      '商品查询被拒绝或返回了未核实的分页。');
    const list = parse(data.content);
    const items = [...list.querySelectorAll('[name=rule_goods_id]')];
    let rapido_titles = 0, beanpole_titles = 0;
    const rows = items.map(el => {
      const item = el.closest('li');
      if (!item || el.disabled || el.type !== 'checkbox' || el.value !== el.getAttribute('goods_id') ||
        item.querySelectorAll('[name=rule_goods_id]').length !== 1 || item.querySelectorAll('.cont').length !== 1)
        return {id:el.value,code:null,checked:false};
      const title = item.querySelector('.cont').textContent;
      if (/RAPIDO/i.test(title)) rapido_titles++;
      if (/BEANPOLE/i.test(title)) beanpole_titles++;
      const codes = [...item.querySelectorAll('p')].map(p => p.textContent.trim()).filter(t => t.startsWith('货号：'));
      return {id:el.value,code:codes.length===1?codes[0].slice(3).trim():null,checked:el.checked};
    });
    selection = {error:data.error,count:data.count,goods_obj:data.goods_obj,rows,rapido_titles,beanpole_titles};
  }
  const after = await detail();
  subject(document);
  check(JSON.stringify(before) === JSON.stringify(after), '读取期间活动内容变化，未出具复查结果。');
  return {packet:{before,after,selection}};
}
