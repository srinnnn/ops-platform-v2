const ORIGIN = 'https://innoadmin.innourl.cn';
const BASE = ORIGIN + '/inno/bonus.php';
const GRANT = {permissions: ['scripting'], origins: [ORIGIN + '/*']};
const SHOP = {internal_scope: 'sit-rapido-review', code: 'GG01', native_id: '19507', name: '微信小程序RD BP'};
const SUBJECT = '三星法绅';
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const couponUrl = id => BASE + '?act=edit&type_id=' + id;
const hasCouponDetail = row => Array.isArray(row?.pageSchema) &&
  ['优惠券名称','优惠券类型'].every(key => typeof row.fields?.[key] === 'string' &&
    row.fields[key].trim() && row.pageSchema.some(entry => entry?.label === key));

// The collector emits one original detail URL per frozen ID, in task order.
export function coversFrozenCoupons(packet, ids) {
  const source = packet?.platform_identity?.coupon_ids;
  return Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length &&
    Array.isArray(source) && source.length === ids.length &&
    Array.isArray(packet?.records) && packet.records.length === ids.length &&
    ids.every((id, i) => validId(id) && source[i] === id && packet.records[i]?.url === couponUrl(id) &&
      hasCouponDetail(packet.records[i]));
}

function fail(reason) {
  const code = 'RAPIDO_' + reason;
  throw Object.assign(new Error(code), {code, closed: reason !== 'CLOSE'});
}

function validate(context) {
  const identity = context?.collector_identity;
  const ids = context?.coupon_ids;
  if (context?.tool !== 'rapido' || context.operation !== 'coupon' ||
      context.application_id !== 'p4-rapido-review' || context.brand_id !== '842552234f8c9496f6c55ba2359ae221' ||
      context.shop_id !== SHOP.internal_scope || !validId(context.task_id) || !validId(context.execution_id) ||
      !/^[a-f0-9]{64}$/.test(context.standard_sha256) || context.coupon_state?.capture_sha256 !== null ||
      identity?.merchant_subject !== SUBJECT || Object.keys(identity.expected_shop || {}).length !== 4 ||
      Object.entries(SHOP).some(([key, value]) => identity.expected_shop[key] !== value) ||
      !Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(validId) ||
      new Set(ids).size !== ids.length) fail('SCOPE');
}

// Standalone isolated-world adapter, derived from functions/p4/tools/rapido/coupon/reader.js.
// Keep only approved coupon fields. Never return HTML, unknown inputs or raw navigation links.
function readPage(expectedUrl, subject, ids, detail, page) {
  const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
  const visible = node => !node.closest('[hidden],[aria-hidden="true"],[inert]') &&
    node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  const elements = selector => [...document.querySelectorAll(selector)].filter(visible);
  const subjects = elements('.login_brand');
  if(location.href!==expectedUrl)return {error:'IDENTITY'};
  if(elements('input[type="password"],input[autocomplete="one-time-code"]').length)return {error:'LOGIN'};
  if(elements('[aria-busy="true"]').length)return {error:'LOADING'};
  if(subjects.length!==1 || clean(subjects[0].innerText)!==subject)return {error:'IDENTITY'};
  const source = new URL(expectedUrl);
  if (detail) {
    const hidden = [...document.querySelectorAll('input[name="type_id"]')];
    if (source.searchParams.get('type_id') !== detail || !ids.includes(detail) || hidden.length > 1 ||
        hidden.some(node => node.value !== detail)) return {error: 'IDENTITY'};
    return extractForm();
  }

  const links = elements('a[href]');
  const found = [];
  const selected = [];
  for (const link of links.filter(a => clean(a.innerText) === '编辑')) {
    const url = new URL(link.href);
    const id = url.searchParams.get('type_id');
    if (url.origin !== source.origin || url.pathname !== source.pathname || url.username || url.password ||
        url.searchParams.getAll('act').length !== 1 || url.searchParams.get('act') !== 'edit' ||
        url.searchParams.getAll('type_id').length !== 1 || !id || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
      return {error: 'IDENTITY'};
    found.push(id);
    if (!ids.includes(id)) continue;
    const row = link.closest('tr,.list-item,.item,.row') || link.parentElement;
    const number = clean(row.innerText).match(/\b\d{8,}(?:\s*-?\s*YHQ)?\b/i)?.[0].replace(/\s/g, '') || '';
    selected.push({id, number, publicationStatus: publication(row)});
  }
  if (!found.length) return {error: 'INCOMPLETE'};
  const next = links.filter(a => /^(下一页|下页|下一頁|Next\s*[>»]?|[>»])$/i.test(clean(a.innerText)) &&
    !a.closest('.disabled,[aria-disabled=true]'));
  const totals = new Set([...clean(document.body.innerText).matchAll(/(?:总计|共|总共)\s*(\d+)\s*(?:个|条)?\s*(?:记录|优惠券)/gu)]
    .map(match => Number(match[1])));
  const filters = new Map();
  for (const script of document.scripts) {
    for (const [, key, , value] of script.textContent.matchAll(/listTable\.filter\.(\w+)\s*=\s*(['"])(.*?)\2/g)) {
      if (filters.has(key) && filters.get(key) !== value) return {error: 'PAGINATION'};
      filters.set(key, value);
    }
  }
  const count = filters.has('page_count') ? Number(filters.get('page_count')) : null;
  if (totals.size > 1 || next.length > 1 || (filters.has('page') && Number(filters.get('page')) !== page) ||
      (count !== null && (!Number.isSafeInteger(count) || count < page || (count > page && !next.length))))
    return {error: 'PAGINATION'};
  let params = null;
  if (next.length) {
    const link = next[0];
    if (/^javascript:pageLink\(3\);?$/i.test(link.getAttribute('href'))) {
      // Legacy pageLink(3) means next, never execute the embedded script.
      if (count === null || !filters.has('page')) return {error: 'PAGINATION'};
      if (page < count) params = filters;
    } else {
      const url = new URL(link.href);
      const query = url.searchParams;
      if (url.origin !== source.origin || url.pathname !== source.pathname || url.username || url.password ||
          url.hash || query.has('type_id') || !['', 'list'].includes(query.get('act') || '') ||
          query.get('page') !== String(page + 1) || new Set(query.keys()).size !== query.size || page === count)
        return {error: 'PAGINATION'};
      params = query;
    }
  }
  // Reconstruct a GET using list filters only, not actions or arbitrary query parameters.
  const nextParams = {}, scope = {};
  if (params?.get('act') === 'list') nextParams.act = 'list';
  for (const key of ['sort_by', 'sort_order', 'from', 'send_type', 'lost', 'date', 'give_type', 'keyword', 'showtype', 'page_size']) {
    const value = filters.get(key) ?? source.searchParams.get(key);
    const forward = params?.get(key);
    if (key === 'from') {
      // Plain next-page links may omit the original list source but cannot replace it.
      if ([value,forward].some(v=>v!=null && v!=='pre')) return {error:'PAGINATION'};
    } else {
      if (value !== null && ((source.searchParams.has(key) && source.searchParams.get(key) !== value) ||
          (forward != null && forward !== value))) return {error: 'PAGINATION'};
      if (value !== null) scope[key] = value;
    }
    if (forward != null) nextParams[key] = forward;
  }
  const total = [...totals][0] ?? null;
  if (total !== null && (!Number.isSafeInteger(total) || total < found.length)) return {error:'PAGINATION'};
  if (Object.hasOwn(scope,'page_size')) {
    const size = Number(scope.page_size);
    if (!Number.isSafeInteger(size) || size < 1 || found.length > size || (params && found.length !== size) ||
        (total !== null && count !== null && Math.ceil(total/size) !== count)) return {error:'PAGINATION'};
  }
  return {found, selected, total, count, scope, next: params ? nextParams : null};

  function publication(row){
    if(!row)return '';
    const table=row.closest('table'),heading=table?.querySelector('thead tr')||table?.rows?.[0];
    const headers=[...(heading?.children||[])],cells=[...row.children];
    const index=headers.findIndex(cell=>/^(发布状态|优惠券状态|上架状态|状态)[:：]?$/.test(clean(cell.innerText)));
    if(index>=0){const value=clean(cells[index]?.innerText);if(value&&value.length<40)return value;}
    const labelled=row.querySelector('[data-label="发布状态"],[data-label="优惠券状态"],.publication-status,.coupon-status');
    if(labelled)return clean(labelled.innerText);
    const explicit=[...row.querySelectorAll('td,span.status,span.label')].find(cell=>!cell.querySelector('a,button')&&/^(未发布|待发布|草稿|未上架|已发布|已上架|已启用|未启用|已停用)$/.test(clean(cell.innerText)));
    return explicit?clean(explicit.innerText):'';
  }

  function extractForm() {
    const norm = s => clean(s).replace(/[\s：:*＊]/g, '');
    const known = ['优惠券名称','优惠券描述','描述是否显示在推广领券页面','发放类型','优惠券类型','是否开启自叠加','是否与其它券叠加','是否特定券','是否参加常规促销','是否折上折','是否计算运费','是否计算分销提成','领券冻结时间','积分叠加使用','储值卡叠加使用','允许转赠','领券次数限制','领券等级限制','注册时间领券限制','打标签'];
    const allowed = [...known, '分享图片', '优惠券样式图', '订单满', '有效期', '有效期类型', '是否还原商品原价',
      '优惠券分享按钮', '详情页显示领劵入口', '前端隐藏优惠券面额区域', '是否显示优惠券名称', '发布状态', '优惠券状态',
      '发放时间', '领取时间', '领券时间', '领券规则', '使用说明', '适用商品', '使用范围', '适用门店'];
    const fields = {}, warnings = [], seen = new Set(), pageSchema = [];
    const controls = e => [...e.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=password]):not([type=file]),textarea,select')].filter(c => visible(c) || (['checkbox','radio'].includes(c.type) && (visible(c.parentElement) || [...(c.labels || [])].some(visible))));
    const binary = key => /^(是否|允许|积分叠加|储值卡叠加|描述是否)/.test(key) || ['优惠券分享按钮','详情页显示领劵入口'].includes(key);
    function imagePath(img) {
      const url = new URL(img.currentSrc || img.src);
      if (!['https://innoimage.innourl.cn', source.origin].includes(url.origin) || url.username || url.password)
        throw Error('IMAGE');
      return url.origin + url.pathname;
    }
    function shortOption(text) {
      text = clean(text);
      return text.match(/^(是|否)(?=$|\s|[*＊])/ )?.[1] || text;
    }
    // Some legacy controls use spans plus hidden inputs instead of native radios.
    function customChoices(row) {
      const result=[];
      for (const e of row.querySelectorAll('.btn_rc_rewrite,[role=radio],[role=checkbox],[class*=radio],[class*=check]')) {
        if(!visible(e) || e.matches('input')) continue;
        let text=clean(e.innerText);
        if(!text) text=clean(e.nextSibling?.textContent);
        if(!text || text.length>60 || /是\s*否/.test(text)) continue;
        text=shortOption(text);
        const classes=[...e.classList].join(' ');
        const aria=e.getAttribute('aria-checked');
        let checked=aria === 'true' || /(?:^|[\s_-])(checked|selected|active|on)(?:$|[\s_-])/i.test(classes);
        if(e.matches('.btn_rc_rewrite')) {
          result.push({text,checked:e.classList.contains('selected')});continue;
        }
        const nested=e.querySelector('input[type=radio],input[type=checkbox]');
        if(nested) checked=nested.checked;
        // Restrict the color fallback to the circular checkbox/radio icon itself.
        if(!checked && aria == null && !/(?:uncheck|unchecked|disabled)/i.test(classes)) {
          for(const icon of [e,...e.querySelectorAll('i,span')]) {
            const color=getComputedStyle(icon).backgroundColor.match(/[\d.]+/g)?.map(Number);
            if(color && (color.length<4 || color[3]>0) && color[2]>150 && color[2]>color[0]+45 && color[1]>70) checked=true;
          }
        }
        result.push({text,checked});
      }
      return result.filter((v,i,a)=>a.findIndex(x=>x.text===v.text && x.checked===v.checked)===i);
    }
    function optionText(c) {
      const label = [...(c.labels || [])].map(l => clean(l.innerText)).filter(Boolean).join(' ');
      if (label && label.length < 80) return shortOption(label);
      let n = c.nextSibling, s = '';
      while (n) {
        if (n.nodeType === 1 && (n.matches('input,select,textarea,label') || n.querySelector('input,select,textarea'))) break;
        s += n.textContent || ''; if (clean(s)) break; n = n.nextSibling;
      }
      s = clean(s).replace(/^[：:]/, '').trim();
      if (s && s.length < 80) return shortOption(s);
      const parent = clean(c.parentElement?.innerText);
      if (parent && parent.length < 40 && controls(c.parentElement).length === 1) return parent;
      warnings.push('选项缺少文字标签');
      return '待确认';
    }
    function put(key, value) {
      if (key in fields && fields[key] !== value) {
        warnings.push(`字段重名：${key}`); let i = 2; while (`${key}（${i}）` in fields) i++; key = `${key}（${i}）`;
      }
      fields[key] = value;
    }
    function read(key, row, labelNode) {
      const cs = controls(row).filter(c => !seen.has(c));
      if (cs.some(c => /pass|csrf|token|secret|session|account|username|login|mobile|phone|email/i.test(c.name + ' ' + c.id)))
        throw Error('FIELD');
      if(key==='优惠券名称'){
        const names = cs.filter(c => c.name === 'type_name' || c.type === 'text');
        if (names.length === 1) put(key, names[0].value);
        return;
      }
      if(key==='分享图片'||key==='优惠券样式图'){
        const images=[...row.querySelectorAll('label.addLabel img')].filter(visible).map((img,i)=>({
          url:imagePath(img),caption:key==='优惠券样式图'?(i===0?'使用前':'使用后'):'分享图片',width:img.naturalWidth||526,height:img.naturalHeight||180
        }));
        put(key,images.length?{kind:'images',items:images}:'');return;
      }
      const nativeChoices=cs.filter(c=>['radio','checkbox'].includes(c.type) && !c.closest('.rc_rewrite_box')?.querySelector('.btn_rc_rewrite'));
      const custom=customChoices(row);
      const hasChoices=nativeChoices.length>0 || custom.length>0;
      let chosen=nativeChoices.filter(c=>c.checked).map(optionText);
      if(!nativeChoices.length) chosen=custom.filter(c=>c.checked).map(c=>c.text);
      chosen=[...new Set(chosen.filter(t=>t!=='全选'))];
      if(binary(key)) {
        const values=chosen.filter(t=>t==='是'||t==='否');
        put(key,values.length===1?values[0]:'');
        if(!hasChoices || values.length>1 || chosen.some(t=>t!=='是'&&t!=='否')) warnings.push(`未能判断勾选状态：${key}`);
      } else if(hasChoices) put(key,chosen.join('；'));
      if (!cs.length) {
        if(binary(key) || hasChoices) return;
        if (key === '打标签') {
          const input=row.querySelector('input.choice_label_val[name=tag_message]');
          if(input){
            const raw=input.value.trim();
            const labels=[...row.querySelectorAll('.choice_label span')].map(e=>clean(e.innerText)).filter(t=>t && t!=='选择标签');
            put(key,raw ? labels.join('；') : '');
            if(raw && !labels.length)warnings.push('标签只有后台存储值，标签名称需核对');
          }else{put(key,'');warnings.push('打标签控件未识别，请核对标签是否已选择');}
          return;
        }
        const copy = row.cloneNode(true);
        const sourceLabels = [...row.querySelectorAll('*')];
        const ix = sourceLabels.indexOf(labelNode);
        if (ix >= 0) copy.querySelectorAll('*')[ix]?.remove();
        copy.querySelectorAll('script,style,.help-block,.help-inline,.tips,.tip,[style*="red"],.text-danger').forEach(e => e.remove());
        let text = clean(copy.innerText || copy.textContent);
        if (text.startsWith(key)) text = text.slice(key.length).replace(/^[：:]/,'').trim();
        if (/^(是否|允许|积分叠加|储值卡叠加|描述是否)/.test(key) && text.includes('是') && text.includes('否')) {
          put(key,''); warnings.push(`未能判断勾选状态：${key}`);
        } else if (text && text.length < 500) put(key, text);
        return;
      }
      cs.forEach(c => seen.add(c));
      const choices = cs.filter(c => c.type === 'radio' || c.type === 'checkbox');
      const ordinary = cs.filter(c => !choices.includes(c));
      const vals = ordinary.map(c => c.tagName === 'SELECT' ? [...c.selectedOptions].map(o => o.value === '' ? '' : clean(o.text)).join('；') : c.value);
      if (key === '是否开启自叠加') {
        if(vals.length) put('自叠加次数（次）',vals[0]);
      } else if (key === '订单满') {
        if(vals.length) put('订单满金额（元）',vals[0]);
        if(vals.length===2) put('抵扣金额（元）',vals[1]);
        else if(vals.length===3) {put('订单满金额上限（元）',vals[1]);put('折扣系数',vals[2]);}
        else warnings.push('订单金额控件数量异常，请人工核对');
        if(hasChoices) {delete fields[key];put('前端隐藏优惠券面额区域',chosen.includes('前端隐藏优惠券面额区域')?'是':chosen.length?'待确认':'否');}
      } else if (key === '有效期') {
        const type=fields['有效期类型'] || '';
        const unit=(type+' '+clean(row.innerText)).match(/单位[：:\s]*([年月天日小时分钟]+)/)?.[1];
        if(vals.length===2 && /规定时间/.test(type)) {put('有效期—开始时间',vals[0]);put('有效期—结束时间',vals[1]);}
        else if(unit) put(`有效期（${unit}）`,vals[0] ?? '');
        else {put('有效期',vals[0] ?? '');warnings.push('有效期单位未识别，请核对有效期类型');}
      } else if (key === '领券冻结时间') {
        put('领券冻结时间（小时）',vals[0] ?? '');
      } else if (key === '领券次数限制' && vals.length === 2) {
        put('领券次数限制方式', vals[0]); put('领券次数限制数量（次）', vals[1]);
      } else if (key === '注册时间领券限制' && vals.length === 2) {
        put('注册时间领券限制—开始', vals[0]); put('注册时间领券限制—结束', vals[1]);
      } else if (vals.length === 1) put((hasChoices || binary(key)) ? `${key}—填写值` : key, vals[0]);
      else if (vals.length > 1) vals.forEach((v, i) => put(`${key}—${i + 1}`, v));
    }
    const candidates = [...document.querySelectorAll('td,th,label,dt,.label,.control-label,.layui-form-label,.form-label,strong,b,span,div')];
    const processed = new Set();
    for (const label of candidates) {
      if (!visible(label) || label.querySelector('input,textarea,select')) continue;
      const text = clean(label.innerText);
      if (!text || text.length > 45 || !/[\u4e00-\u9fff]/.test(text)) continue;
      const key = allowed.find(k => norm(k) === norm(text));
      if (!key) continue;
      let row = label.closest('tr,.form-group,.control-group,.layui-form-item,.form-item,dl');
      if (!row) {
        let e = label.parentElement;
        for (let i=0; e && i<4; i++, e=e.parentElement) {
          const descendants = controls(e);
          if (descendants.length && descendants.length < 15 && clean(e.innerText).length < 1500) { row = e; break; }
        }
      }
      if (!row || processed.has(row)) continue;
      // A row's first label owns it; option labels never become field names.
      if (!known.includes(key)) {
        if (!label.matches('td:first-child,th:first-child,dt,.control-label,.layui-form-label,.form-label,.label,strong,b')) continue;
      }
      if (pageSchema.some(item => item.label === key)) return {error: 'INCOMPLETE'};
      pageSchema.push({label: key});
      processed.add(row); read(key, row, label);
    }
    const missing = known.filter(k => !(k in fields) && !(k==='是否折上折' && '是否还原商品原价' in fields) && !Object.keys(fields).some(f => f.startsWith(k + '—') || f.startsWith(k + '方式') || f.startsWith(k+'（')));
    if (missing.length) warnings.push(`未识别到字段，请检查是否未加载或不适用：${missing.join('、')}`);
    return {fields, warnings, pageSchema};
  }
}

// Never switch, navigate or close an existing employee tab. Each visit owns just
// one new tab and finishes its close check before the next visit can start.
export async function collectRapido({browser, context, checkpoint, signal}) {
  validate(context);
  const {task_id, standard_sha256, operation} = context;
  const ids = [...context.coupon_ids];
  const checkAbort = () => { if (signal?.aborted) fail('ABORTED'); };
  async function requireGrant() {
    checkAbort();
    let allowed;
    try { allowed = await browser.permissions.contains(GRANT); } catch {}
    if (!allowed) fail('PERMISSION');
    checkAbort();
  }
  await requireGrant();
  async function verify() {
    checkAbort();
    try { if (await checkpoint() === false) fail('CHECKPOINT'); } catch { checkAbort(); fail('CHECKPOINT'); }
    await requireGrant();
  }

  async function visit(url, detail, page) {
    await verify();
    let id;
    try { id = (await browser.tabs.create({url, active: false})).id; } catch { fail('CLOSE'); }
    if (!Number.isInteger(id) || id < 0) fail('CLOSE');
    let frames;
    try {
      const until = Date.now() + 25000;
      while (Date.now() < until) {
        checkAbort();
        const tab = await browser.tabs.get(id);
        if (tab.id !== id || tab.active) break;
        if (tab.status === 'complete' && tab.url !== 'about:blank' && !tab.pendingUrl) {
          if (tab.url !== url) {
            if (tab.url && new URL(tab.url).origin===ORIGIN &&
                /\/(?:login|signin)(?:\.php)?$/.test(new URL(tab.url).pathname))frames=[{frameId:0,result:{error:'LOGIN'}}];
            break;
          }
          await verify();
          frames = await browser.scripting.executeScript({
            target: {tabId: id, frameIds: [0]}, world: 'ISOLATED', func: readPage,
            args: [url, SUBJECT, ids, detail, page]
          });
          const after = await browser.tabs.get(id);
          if (after.id !== id || after.active || after.status !== 'complete' || after.pendingUrl || after.url !== url)
            frames = null;
          if (frames?.length===1 && frames[0]?.frameId===0 && frames[0].result?.error==='LOADING') {
            frames=null;
            await new Promise(resolve=>setTimeout(resolve,200));
            continue;
          }
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    } catch (error) {
      checkAbort();
      if (error?.code === 'RAPIDO_CHECKPOINT') fail('CHECKPOINT');
      if (error?.code === 'RAPIDO_PERMISSION') fail('PERMISSION');
      fail('PAGE');
    } finally {
      try { await browser.tabs.remove(id); } catch {}
      let remaining;
      try { remaining = await browser.tabs.query({}); } catch {}
      if (!Array.isArray(remaining) || remaining.some(tab => !Number.isInteger(tab?.id) || tab.id === id)) fail('CLOSE');
    }
    checkAbort();
    if (frames?.length !== 1 || frames[0]?.frameId !== 0 || !frames[0].result) fail('PAGE');
    const result = frames[0].result;
    if (result.error) fail(['IDENTITY', 'LOGIN', 'PAGINATION', 'INCOMPLETE'].includes(result.error) ? result.error : 'PAGE');
    return result;
  }

  const seen = new Set();
  const selected = new Map();
  let total = null, count = null, scope, url = BASE + '?from=pre';
  for (let page = 1; url; page++) {
    const list = await visit(url, null, page);
    const current = JSON.stringify(list.scope);
    if (page > 1 && (list.total !== total || list.count !== count || current !== scope)) fail('PAGINATION');
    scope = current;
    total = list.total;
    count = list.count;
    for (const id of list.found) {
      if (seen.has(id)) fail('PAGINATION');
      seen.add(id);
    }
    for (const entry of list.selected) selected.set(entry.id, entry);
    if (total !== null && (seen.size > total || (seen.size === total) === !!list.next)) fail('PAGINATION');
    url = list.next ? BASE + '?' + new URLSearchParams({...list.next, page: String(page + 1)}) : null;
  }
  if (selected.size !== ids.length || ids.some(id => !selected.has(id))) fail('INCOMPLETE');

  const records = [];
  for (const id of ids) {
    const {number, publicationStatus} = selected.get(id);
    const url = couponUrl(id);
    const {fields, warnings, pageSchema} = await visit(url, id, null);
    if (!hasCouponDetail({fields,pageSchema})) fail('INCOMPLETE');
    records.push({url, number, publicationStatus, fields, warnings, pageSchema});
  }
  await verify();
  const platform_identity = {
    version: 1, context_kind: 'MERCHANT_GLOBAL', source_url: records.at(-1).url,
    subject_selector: '.login_brand', subject_count: 1, subject: SUBJECT,
    coupon_ids: ids, expected_shop: {...SHOP}, coupon_shop_scope: 'UNKNOWN', coupon_brand_scope: 'UNKNOWN'
  };
  return {packet: {task_id, standard_sha256, operation, collection_complete: true, records, platform_identity}, closed: true};
}
