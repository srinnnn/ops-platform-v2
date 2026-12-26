import {
  COUPON_FILTERS, COUPON_PATH, EXPECTED_SHOP, INNO_IMAGE_ORIGIN, INNO_ORIGIN, MERCHANT_SUBJECT,
  checkPagination, isPrivateControl, readPage, requireCapture, validCouponId, verifyMerchantSubject,
} from './inno-api.mjs';

const couponBase = INNO_ORIGIN + COUPON_PATH;
const firstPage = COUPON_PATH + '?from=pre';
const clean = value => (value ?? '').replace(/\s+/gu, ' ').trim();
const excluded = 'script,style,input,textarea,select,button,[hidden],[inert],[aria-hidden="true"]';

// 只取标签、列表和选项的文字，避免把脚本、隐藏域或相邻输入框的内容当作页面文字。
function textOf(node) {
  if (node?.nodeType === 3) return node.textContent;
  if (!node || node.nodeType !== 1 || node.matches(excluded)) return '';
  return clean([...node.childNodes].map(textOf).join(' '));
}

function couponLink(link) {
  const href = link.getAttribute('href');
  checkPagination(URL.canParse(href, couponBase));
  const url = new URL(href, couponBase);
  checkPagination(url.origin === INNO_ORIGIN && url.pathname === COUPON_PATH &&
    !url.username && !url.password && !url.hash && new Set(url.searchParams.keys()).size === url.searchParams.size);
  return url.searchParams;
}

function listEntry(link) {
  const query = couponLink(link);
  const id = query.get('type_id');
  checkPagination(query.get('act') === 'edit' && validCouponId(id) && query.size === 2);
  const row = link.closest('tr,.list-item,.item,.row') ?? link.parentElement;
  const number = textOf(row).match(/\b\d{8,}(?:\s*-?\s*YHQ)?\b/i)?.[0].replace(/\s/g, '') ?? '';
  const table = row.closest('table');
  const heading = table?.querySelector('thead tr') ?? table?.rows[0];
  const index = [...(heading?.cells ?? [])].findIndex(cell => /^(发布状态|优惠券状态|上架状态|状态)[:：]?$/.test(textOf(cell)));
  const status = row.cells?.[index] ?? row.querySelector(
    '[data-label="发布状态"],[data-label="优惠券状态"],.publication-status,.coupon-status');
  const publicationStatus = textOf(status) || [...row.querySelectorAll('td,span.status,span.label')]
    .map(textOf).find(value => /^(未发布|待发布|草稿|未上架|已发布|已上架|已启用|未启用|已停用)$/.test(value)) || '';
  return {id, number, publicationStatus};
}

function listFilters(doc) {
  const filters = new Map();
  const assignment = /\blistTable\.filter\.(\w+)\s*=\s*(?:(['"])(.*?)\2|(\d+))\s*(?=;|$)/gm;
  for (const script of doc.querySelectorAll('script')) {
    for (const [, key, , quoted, numeric] of script.textContent.matchAll(assignment)) {
      if (!COUPON_FILTERS.includes(key) && !['page', 'page_count', 'record_count', 'act'].includes(key)) continue;
      const value = quoted ?? numeric;
      checkPagination(!filters.has(key) || filters.get(key) === value);
      filters.set(key, value);
    }
  }
  return filters;
}

function pageNumber(value) {
  if (value == null) return null;
  checkPagination(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

export function parseCouponListPage(doc, page = 1, path = firstPage) {
  verifyMerchantSubject(doc);
  const links = [...doc.querySelectorAll('a[href]')].filter(link => !link.closest('[hidden],[aria-hidden="true"]'));
  const entries = links.filter(link => textOf(link) === '编辑').map(listEntry);
  requireCapture(entries.length > 0);
  checkPagination(new Set(entries.map(item => item.id)).size === entries.length);
  const filters = listFilters(doc);
  const source = new URL(path, INNO_ORIGIN).searchParams;
  const totals = new Set([...textOf(doc.body).matchAll(/(?:总计|共)\s*(\d+)\s*(?:个|条)?\s*(?:记录|优惠券)/gu)]
    .map(match => pageNumber(match[1])));
  if (filters.has('record_count')) totals.add(pageNumber(filters.get('record_count')));
  const total = [...totals][0] ?? null;
  const pages = pageNumber(filters.get('page_count'));
  const size = pageNumber(filters.get('page_size') ?? source.get('page_size'));
  checkPagination(totals.size <= 1 && (!filters.has('page') || pageNumber(filters.get('page')) === page) &&
    (pages === null || pages >= page) && (!size || !total || !pages || Math.ceil(total / size) === pages));

  const nextLinks = links.filter(link => /^(下一?页|下一頁|Next\s*[>»]?|[>»])$/i.test(textOf(link)) &&
    !link.closest('.disabled,[aria-disabled="true"]'));
  checkPagination(nextLinks.length <= 1);
  let forward;
  if (nextLinks.length) {
    // 旧后台用固定标记表示下一页，只识别该标记，绝不执行链接。
    if (/^javascript:pageLink\(3\);?$/i.test(nextLinks[0].getAttribute('href'))) {
      checkPagination(filters.has('page') && pages !== null);
      if (page < pages) forward = filters;
    } else {
      forward = couponLink(nextLinks[0]);
      checkPagination(!forward.has('type_id') && forward.get('page') === String(page + 1));
    }
  }
  checkPagination((pages === null || Boolean(forward) === (page < pages)) &&
    (!size || (forward ? entries.length === size : entries.length <= size)));
  const params = new URLSearchParams();
  if (forward?.has('act')) {
    checkPagination(forward.get('act') === 'list');
    params.set('act', 'list');
  }
  const scope = {};
  for (const key of COUPON_FILTERS) {
    const value = filters.get(key) ?? source.get(key);
    const next = forward?.get(key);
    if (key === 'from') {
      checkPagination((value == null || value === 'pre') && (next == null || next === 'pre'));
    } else {
      checkPagination((!source.has(key) || source.get(key) === value) && (next == null || next === value));
      if (value != null) scope[key] = value;
    }
    if (next != null) params.set(key, next);
  }
  params.set('page', String(page + 1));
  return {entries, total, pages, size, scope, next: forward ? COUPON_PATH + '?' + params : null};
}

async function readCouponList(client, ids) {
  const found = new Map();
  let baseline, size, path = firstPage;
  for (let page = 1; path; page++) {
    const doc = await readPage(path, client);
    const result = parseCouponListPage(doc, page, path);
    const {entries, total, pages, scope, next} = result;
    const signature = JSON.stringify({total, pages, scope});
    baseline ??= signature;
    size ??= result.size ?? entries.length;
    checkPagination(signature === baseline && (next ? entries.length === size : entries.length <= size));
    for (const {id, number, publicationStatus} of entries) {
      checkPagination(!found.has(id));
      found.set(id, {number, publicationStatus});
    }
    checkPagination(total === null || (next ? found.size < total : found.size === total));
    path = next;
  }
  requireCapture(ids.every(id => found.has(id)), 'INCOMPLETE_CAPTURE', '未找到全部冻结优惠券，请核对原任务的券编号。');
  return found;
}

const switches = new Set([
  '描述是否显示在推广领券页面', '是否开启自叠加', '是否与其它券叠加', '是否特定券', '是否参加常规促销',
  '是否折上折', '是否计算运费', '是否计算分销提成', '积分叠加使用', '储值卡叠加使用', '允许转赠',
  '是否还原商品原价', '优惠券分享按钮', '详情页显示领劵入口', '详情页显示领券入口',
  '前端隐藏优惠券面额区域', '是否显示优惠券名称',
]);
const couponLabels = new Set([
  ...switches, '优惠券名称', '优惠券描述', '发放类型', '优惠券类型', '领券冻结时间', '领券次数限制',
  '领券等级限制', '注册时间领券限制', '打标签', '分享图片', '优惠券样式图', '订单满', '有效期', '有效期类型',
  '发布状态', '优惠券状态', '发放时间', '领取时间', '领券时间', '领券规则', '使用说明', '适用商品', '使用范围', '适用门店',
]);

function couponControls(row) {
  return [...row.querySelectorAll('input,textarea,select')].filter(control =>
    !/^(hidden|submit|button|reset|image)$/.test(control.type) && !isPrivateControl(control) &&
    !control.closest('[hidden],[aria-hidden="true"],[inert]'));
}

function optionLabel(option) {
  const labels = [...(option.labels ?? [])].map(textOf).join(' ');
  const text = clean(labels || textOf(option) || textOf(option.nextSibling)).replace(/^[:：]\s*/, '');
  const value = text || (option.tagName === 'INPUT' ? option.getAttribute('value') ?? '' : '');
  return value.match(/^(是|否)(?=$|\s|[*＊])/)?.[1] ?? value;
}

function couponChoices(row, controls) {
  const custom = [...row.querySelectorAll('.btn_rc_rewrite:not(input)')].filter(el =>
    !el.closest('[hidden],[aria-hidden="true"],[inert]'));
  const native = controls.filter(el => ['radio', 'checkbox'].includes(el.type) &&
    !el.closest('.rc_rewrite_box')?.querySelector('.btn_rc_rewrite'));
  if (!custom.length && !native.length) return null;
  const selected = [...custom.filter(el => el.classList.contains('selected')), ...native.filter(el => el.checked)];
  return [...new Set(selected.map(optionLabel).filter(text => text && text !== '全选'))];
}

function couponImages(row, key) {
  const items = [...row.querySelectorAll('label.addLabel img')].map((image, index) => {
    const src = image.getAttribute('src')?.trim();
    requireCapture(src && URL.canParse(src, couponBase));
    const url = new URL(src, couponBase);
    requireCapture([INNO_IMAGE_ORIGIN, INNO_ORIGIN].includes(url.origin) && url.protocol === 'https:' &&
      !url.username && !url.password, 'INCOMPLETE_CAPTURE', '优惠券图片来源无法核实，请检查商家后台的图片。');
    const caption = key === '分享图片' ? key : (index === 0 ? '使用前' : '使用后');
    return {url: url.origin + url.pathname, caption, width: image.width || 526, height: image.height || 180};
  });
  return items.length ? {kind: 'images', items} : '';
}

function readCouponField(key, row, fields, warnings) {
  if (key === '分享图片' || key === '优惠券样式图') {
    fields[key] = couponImages(row, key);
    return;
  }
  if (key === '打标签' && row.querySelector('.choice_label')) {
    fields[key] = [...row.querySelectorAll('.choice_label span')].map(textOf)
      .filter(text => text && text !== '选择标签').join('；');
    return;
  }
  const controls = couponControls(row);
  if (key === '优惠券名称') {
    const names = controls.filter(el => el.name === 'type_name' || el.type === 'text');
    requireCapture(names.length === 1);
    fields[key] = names[0].value;
    return;
  }
  const choices = couponChoices(row, controls);
  const values = controls.filter(el => !['radio', 'checkbox'].includes(el.type)).map(el =>
    el.tagName === 'SELECT' ? [...el.selectedOptions].map(opt => opt.value ? clean(opt.text) : '').join('；') : el.value);
  if (switches.has(key)) {
    const options = choices ?? values.filter(value => ['是', '否'].includes(value));
    fields[key] = options.length === 1 && ['是', '否'].includes(options[0]) ? options[0] : '';
    if (!fields[key]) warnings.push('未能判断勾选状态，请核对' + key);
    if (key === '是否开启自叠加' && choices && values.length) fields['自叠加次数（次）'] = values[0];
  } else if (key === '订单满') {
    requireCapture(values.length === 2 || values.length === 3);
    fields['订单满金额（元）'] = values[0];
    if (values.length === 2) fields['抵扣金额（元）'] = values[1];
    else {
      fields['订单满金额上限（元）'] = values[1];
      fields['折扣系数'] = values[2];
    }
    if (choices) fields['前端隐藏优惠券面额区域'] = choices.includes('前端隐藏优惠券面额区域') ? '是' : choices.length ? '待确认' : '否';
  } else if (key === '有效期') {
    const unit = (fields['有效期类型'] + ' ' + textOf(row)).match(/单位[：:\s]*([年月天日小时分钟]+)/)?.[1];
    if (values.length === 2) [fields['有效期—开始时间'], fields['有效期—结束时间']] = values;
    else fields[unit ? '有效期（' + unit + '）' : key] = values[0] ?? '';
  } else if (key === '领券冻结时间') {
    fields['领券冻结时间（小时）'] = values[0] ?? '';
  } else if (key === '领券次数限制' && values.length === 2) {
    [fields['领券次数限制方式'], fields['领券次数限制数量（次）']] = values;
  } else if (key === '注册时间领券限制' && values.length === 2) {
    [fields['注册时间领券限制—开始'], fields['注册时间领券限制—结束']] = values;
  } else {
    if (choices) fields[key] = choices.join('；');
    if (values.length === 1) fields[choices ? key + '—填写值' : key] = values[0];
    if (values.length > 1) values.forEach((value, i) => { fields[key + '—' + (i + 1)] = value; });
    if (!choices && !values.length && !row.querySelector('input,select,textarea') && row.cells?.length === 2)
      fields[key] = textOf(row.cells[1]);
  }
}

export function parseCouponDetailPage(doc, id) {
  verifyMerchantSubject(doc);
  const hidden = doc.querySelectorAll('input[name="type_id"]');
  requireCapture(validCouponId(id) && hidden.length === 1 && hidden[0].type === 'hidden' &&
    !isPrivateControl(hidden[0]) && hidden[0].value === id,
    'IDENTITY_MISMATCH', '优惠券详情编号和原任务不一致，请核对商家后台。');
  const fields = {}, warnings = [], pageSchema = [];
  const processed = new Set();
  const labels = (hidden[0].form ?? doc).querySelectorAll(
    'td:first-child,th:first-child,label,dt,.label,.control-label,.layui-form-label,.form-label,strong,b,span,div');
  for (const label of labels) {
    if (label.closest('[hidden],[aria-hidden="true"],[inert]') || label.querySelector('input,textarea,select')) continue;
    const key = textOf(label).replace(/[\s：:*＊]/g, '');
    if (!couponLabels.has(key)) continue;
    const row = label.closest('tr,.form-group,.control-group,.layui-form-item,.form-item,dl') ?? label.parentElement;
    if (!row || processed.has(row)) continue;
    requireCapture(!pageSchema.some(entry => entry.label === key));
    processed.add(row);
    pageSchema.push({label: key});
    readCouponField(key, row, fields, warnings);
  }
  requireCapture(fields['优惠券名称']?.trim() && fields['优惠券类型']?.trim());
  return {fields, warnings, pageSchema};
}

export async function collectCoupons({fetchImpl, parseHtml, couponIds, taskId, standardSha256}) {
  const ids = Array.isArray(couponIds) && couponIds.length <= 500 ? [...couponIds] : [];
  requireCapture(ids.length > 0 && ids.every(validCouponId) && new Set(ids).size === ids.length &&
    validCouponId(taskId) && typeof standardSha256 === 'string' && /^[0-9a-f]{64}$/.test(standardSha256),
    'INCOMPLETE_CAPTURE', '任务或冻结券编号无效，请核对原任务的优惠券清单。');
  const client = {fetchImpl, parseHtml};
  const found = await readCouponList(client, ids);
  const records = [];
  for (const id of ids) {
    const url = couponBase + '?act=edit&type_id=' + id;
    const detail = parseCouponDetailPage(await readPage(url, client), id);
    records.push({url, ...found.get(id), ...detail});
  }
  const platform_identity = {
    version: 1, context_kind: 'MERCHANT_GLOBAL', source_url: records.at(-1).url,
    subject_selector: '.login_brand', subject_count: 1, subject: MERCHANT_SUBJECT,
    coupon_ids: ids, expected_shop: EXPECTED_SHOP, coupon_shop_scope: 'UNKNOWN', coupon_brand_scope: 'UNKNOWN',
  };
  return {task_id: taskId, standard_sha256: standardSha256, operation: 'coupon',
    collection_complete: true, records, platform_identity};
}
