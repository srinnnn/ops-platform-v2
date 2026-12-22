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

export async function capturePromotion(target) {
  const root = '/inno/promotion_rule.php';
  const check = (ok, message = '商家页面与已核定的活动范围不符，已停止读取。') => {
    if (!ok) throw new Error(message);
  };
  check(location.origin === 'https://innoadmin.innourl.cn' && location.pathname === root &&
    !location.search && !location.hash && window.top === window.self);
  const idPattern = /^[1-9][0-9]{0,18}$/;
  const subject = dom => {
    const headers = dom.querySelectorAll('.login_brand');
    check(headers.length === 1 && headers[0].textContent.trim() === '三星法绅',
      '未核实商家主体。请核对当前登录的商家账号。');
    return headers[0].textContent.trim();
  };
  subject(document);
  // Template contents stay inert, including embedded scripts and image URLs.
  const parse = text => {
    const template = document.createElement('template');
    template.innerHTML = text;
    return template.content;
  };
  const read = async (url, init) => {
    const response = await fetch(url, {...init, mode:'same-origin', credentials:'same-origin',
      cache:'no-store', redirect:'error', referrerPolicy:'no-referrer',
      signal:target.signal ? AbortSignal.any([target.signal,AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000)});
    check(response.status === 200 && !response.redirected && response.url === location.origin + url,
      '未取得商家查询结果，请检查登录状态。');
    return response;
  };
  // The operator supplies the permitted set at startup. No page-supplied URL or filter.
  if (target.connect) {
    const parent = window.opener;
    check(parent && /^http:\/\/127\.0\.0\.1:\d+$/.test(target.connect));
    const {port1,port2} = new MessageChannel();
    let active;
    window.addEventListener('pagehide',()=>{
      active?.controller.abort();
      port1.postMessage({disconnected:true});
      port1.close();
    },{once:true});
    port1.onmessage = async ({data}) => {
      if(data.probe){
        port1.postMessage({ack:data.probe});
        return;
      }
      const {run,id} = data;
      if(data.cancel){
        if(active?.run===run)active.controller.abort();
        return;
      }
      try {
        const current = target.activities.find(a=>a.rule_id===id);
        check(current && typeof run==='string');
        active?.controller.abort();
        active={run,controller:new AbortController()};
        const result = await capturePromotion({current,signal:active.controller.signal});
        port1.postMessage({run,id,result});
      } catch {
        port1.postMessage({run,id,failed:true});
      } finally {
        if(active?.run===run)active=null;
      }
    };
    parent.postMessage(target.challenge,target.connect,[port2]);
    window.opener=null;
    return true;
  }

  async function catalog() {
    const doc=parse(await (await read(root,{method:'GET'})).text());
    subject(doc);
    const number=(container,selector)=>{
      const values=container.querySelectorAll(selector);
      check(values.length===1);
      return Number(values[0].textContent.trim());
    };
    const total=number(doc,'#totalRecords');
    const size=Number(doc.querySelector('#listDiv #pageSize')?.value);
    const pages=number(doc,'#totalPages');
    check(Number.isSafeInteger(total) && total>0 && Number.isSafeInteger(size) && size>0 &&
      pages===Math.ceil(total/size) && pages<=500 && number(doc,'#pageCurrent')===1);
    const entries=[];
    const seen=new Set();
    function add(d,page) {
      const links=[...d.querySelectorAll('a[href^="?act=edit&rule_id="]')];
      check(links.length===Math.min(size,total-(page-1)*size) && number(d,'#pageCurrent')===page &&
        number(d,'#totalRecords')===total && number(d,'#totalPages')===pages);
      for(const link of links) {
        const id=link.getAttribute('href').split('=').at(-1);
        const tr=link.closest('tr');
        check(idPattern.test(id) && !seen.has(id) && tr?.cells.length===6 &&
          link.getAttribute('href')==='?act=edit&rule_id='+id);
        seen.add(id);
        const cells=[...tr.cells].map(c=>c.textContent.trim());
        const kind=({'商品金额':'AMOUNT_OFF','商品数量':'QUANTITY_DISCOUNT'})[cells[1]];
        if(kind)entries.push({rule_id:id,name:cells[0],kind,starts_at:cells[3],ends_at:cells[4]});
      }
    }
    add(doc,1);
    for(let page=2;page<=pages;page++) {
      const body=new URLSearchParams({act:'query',start_date:'',end_date:'',record_count:total,
        page_size:size,page,page_count:pages,start:(page-2)*size,init:1});
      const data=await (await read(root+'?is_ajax=1',{method:'POST',body})).json();
      const f=data.filter;
      check(data.error===0 && f.page===page && f.page_size===size && Number(f.record_count)===total &&
        f.page_count===pages && data.page_count===pages && f.start===(page-1)*size &&
        f.start_date==='' && f.end_date==='');
      add(parse(data.content),page);
    }
    check(seen.size===total);
    return {entries,total,pages};
  }

  let scope=target;
  let listing;
  if(target.discover||target.current){
    const {entries,total,pages}=await catalog();
    listing={total,pages};
    if(target.discover){
      const activities=target.discover.map(key=>{
        const matches=entries.filter(e=>key.rule_id ? e.rule_id===key.rule_id :
          e.name===key.name && e.kind===key.kind);
        check(matches.length===1 && (!key.name||matches[0].name===key.name) &&
          (!key.kind||matches[0].kind===key.kind),'活动不唯一或已变更，请核对活动编号。');
        return matches[0];
      });
      check(new Set(activities.map(e=>e.rule_id)).size===activities.length);
      return {activities,listing};
    }
    scope=entries.find(e=>e.rule_id===target.current.rule_id);
    check(scope && scope.name===target.current.name && scope.kind===target.current.kind);
  } else {
    const matches = [...document.querySelectorAll('tr')].filter(row => {
      const cells = [...row.cells].map(cell => cell.textContent.trim());
      return cells[0] === scope.name && cells[3] === scope.starts_at && cells[4] === scope.ends_at;
    });
    check(matches.length === 1 && matches[0].querySelectorAll('a[href="?act=edit&rule_id=' + scope.rule_id + '"]').length === 1,
      '当前列表没有唯一匹配的已指定活动，请核对活动信息。');
  }
  check(scope && Object.keys(scope).sort().join() === 'ends_at,kind,name,rule_id,starts_at' &&
    Object.values(scope).every(value => typeof value === 'string' && value && value.trim() === value) &&
    idPattern.test(scope.rule_id) && ['AMOUNT_OFF','QUANTITY_DISCOUNT'].includes(scope.kind));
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
  let selectedIds;
  if (selected) {
    const ids = before.fields.filter(el => el.name === 'goods_ids');
    check(ids.length === 1);
    const raw = ids[0].value;
    const entries = Object.entries(JSON.parse(raw));
    check(entries.length > 0 && entries.every(([key,value]) => idPattern.test(key) && key === value) &&
      entries.length === raw.split(':').length - 1, '已选商品编号不完整，已停止读取。');
    selectedIds=new Set(entries.map(([key])=>key));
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
  // Verify the catalog's own brand options. A title match never identifies a brand.
  async function brands(rows) {
    const returned=Object.entries(JSON.parse(selection.goods_obj));
    const byId=new Map(rows.map(r=>[r.id,r.code]));
    if(selection.count!==selectedIds.size || returned.length!==selectedIds.size ||
      selection.goods_obj.split(':').length-1!==returned.length ||
      returned.some(([id,value])=>id!==value||!selectedIds.has(id)) ||
      rows.length!==selectedIds.size || byId.size!==rows.length || new Set(byId.values()).size!==rows.length ||
      rows.some(r=>!selectedIds.has(r.id)||!r.code||/[,，\s]/.test(r.code)||!r.checked))return null;
    const goods=parse(await (await read('/inno/goods.php?act=list',{method:'GET'})).text());
    subject(goods);
    const scripts=[...goods.querySelectorAll('script')].flatMap(s=>s.textContent.split('\n'));
    const lines=scripts.filter(l=>l.trim().startsWith('var optionsListJSON = '));
    if(lines.length!==1)return null;
    const options=JSON.parse(lines[0].split('`')[1]);
    const labels=['RAPIDO','BEANPOLE','BEANPOLE SPORT'];
    const ids=labels.map(name=>options.filter(o=>o.goods_brand_name===name));
    check(ids.every(a=>a.length===1 && idPattern.test(a[0].goods_brand_id)));
    const filters=ids.map(a=>a[0].goods_brand_id);
    check(new Set(filters).size===3 && filters[0]==='190');
    const keyword=rows.map(r=>r.code).join(',');
    const stats=[];
    for(const brand of ['0',...filters]){
      const body=new URLSearchParams({act:'query',cat_id:'-1',vcat_id:'0',brand_id:'66',goods_brand_id:brand,
        is_on_sale:'-1',sale_type:'-1',sale_kind:'-1',keyword,search_type:'0',page:1,init:1});
      const data=await (await read('/inno/goods.php?is_ajax=1',{method:'POST',body})).json();
      const f=data.filter;
      check(data.error===0 && String(f.goods_brand_id)===brand && String(f.brand_id)==='66' && Number(f.page)===1);
      const count=Number(f.record_count);
      const sample=[...parse(data.content).querySelectorAll('[name="checkboxes[]"]')].map(el=>({
        id:el.value,code:el.closest('tr')?.cells[3]?.textContent.trim()
      }));
      check(Number.isSafeInteger(count) && count>=0 && sample.length===Math.min(f.page_size,count) &&
        sample.every(r=>r.code && byId.get(r.id)===r.code));
      stats.push({brand,count,sample});
    }
    return {filters,stats};
  }
  let evidence=null;
  if(listing && selection){
    try {evidence=await brands(selection.rows);}
    catch {evidence=null;} // Keep independently verified settings, never infer absent brands.
  }
  const after = await detail();
  subject(document);
  check(JSON.stringify(before) === JSON.stringify(after), '读取期间活动内容变化，未出具复查结果。');
  const packet={before,after,selection};
  return listing ? {scope,packet,listing,evidence} : {packet};
}
