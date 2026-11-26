// This function runs inside the coupon detail document. It reads only.
function extractForm() {
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
  const norm = s => clean(s).replace(/[\s：:*＊]/g, '');
  const known = ['优惠券名称','优惠券描述','描述是否显示在推广领券页面','发放类型','优惠券类型','是否开启自叠加','是否与其它券叠加','是否特定券','是否参加常规促销','是否折上折','是否计算运费','是否计算分销提成','领券冻结时间','积分叠加使用','储值卡叠加使用','允许转赠','领券次数限制','领券等级限制','注册时间领券限制','打标签'];
  const fields = {}, warnings = [], seen = new Set(), layout = {};
  const visible = e => !!(e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
  const controls = e => [...e.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=password]):not([type=file]),textarea,select')].filter(c => visible(c) || (['checkbox','radio'].includes(c.type) && (visible(c.parentElement) || [...(c.labels || [])].some(visible))));
  const binary = key => /^(是否|允许|积分叠加|储值卡叠加|描述是否)/.test(key) || ['优惠券分享按钮','详情页显示领劵入口'].includes(key);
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
    warnings.push(`选项缺少文字标签：${c.name || c.id || '未知控件'}`);
    return `[待确认：选项值 ${c.value}]`;
  }
  function put(key, value) {
    if (key in fields && fields[key] !== value) {
      warnings.push(`字段重名：${key}`); let i = 2; while (`${key}（${i}）` in fields) i++; key = `${key}（${i}）`;
    }
    fields[key] = value;
  }
  function read(key, row, labelNode) {
    const cs = controls(row).filter(c => !seen.has(c));
    if(key==='优惠券名称'){
      const name=cs.find(c=>c.name==='type_name') || cs.find(c=>c.type==='text');
      if(name){cs.forEach(c=>seen.add(c));put(key,name.value);}
      return;
    }
    if(key==='分享图片'||key==='优惠券样式图'){
      const images=[...row.querySelectorAll('label.addLabel img')].filter(visible).map((img,i)=>({
        url:img.currentSrc||img.src,caption:key==='优惠券样式图'?(i===0?'使用前':'使用后'):'分享图片',width:img.naturalWidth||526,height:img.naturalHeight||180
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
          put(key,raw ? labels.join('；') || raw : '');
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
    const key = known.find(k => norm(k) === norm(text)) || text.replace(/[：:*＊]+$/g, '').trim();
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
    processed.add(row); read(key, row, label);
  }
  const remaining = controls(document).filter(c => !seen.has(c));
  for (const c of remaining) {
    const k = `未映射字段：${c.name || c.id || c.tagName.toLowerCase()}`;
    if (c.type === 'radio' || c.type === 'checkbox') { if (c.checked) put(k, optionText(c)); }
    else put(k, c.tagName === 'SELECT' ? [...c.selectedOptions].map(o => o.text).join('；') : c.value);
  }
  if (remaining.length) warnings.push(`${remaining.length} 个控件未关联字段名，请核对“未映射字段”列`);
  if (!('优惠券名称' in fields)) throw new Error('未识别优惠券名称，可能未登录、页面布局不匹配或详情在未识别的框架中');
  const missing = known.filter(k => !(k in fields) && !(k==='是否折上折' && '是否还原商品原价' in fields) && !Object.keys(fields).some(f => f.startsWith(k + '—') || f.startsWith(k + '方式') || f.startsWith(k+'（')));
  if (missing.length) warnings.push(`未识别到字段，请检查是否未加载或不适用：${missing.join('、')}`);
  const pageSchema=[...document.querySelectorAll('td.label,th.label')].filter(visible).map(label=>({label:clean(label.innerText),html:label.closest('tr').outerHTML}));
  return {fields, warnings, layout, pageSchema};
}

function discoverList() {
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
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
  const links = [...document.querySelectorAll('a[href]')];
  const entries = links.filter(a => clean(a.innerText) === '编辑').map(a => {
    const row = a.closest('tr') || a.closest('.list-item,.item,.row') || a.parentElement.parentElement;
    const text = clean(row?.innerText);
    return {url: a.href, name: clean(row?.querySelector('strong,b')?.innerText) || '', number: text?.match(/\b\d{8,}(?:\s*-?\s*YHQ)?\b/i)?.[0]?.replace(/\s/g,'') || '',publicationStatus:publication(row)};
  });
  const next = links.find(a => /^(下一页|下页|下一頁|Next\s*[>»]?|[>»])$/i.test(clean(a.innerText)) && !a.closest('.disabled,[aria-disabled=true]'));
  const source=[...document.scripts].map(s=>s.textContent||'').join('\n');
  const filters=Object.fromEntries([...source.matchAll(/listTable\.filter\.(\w+)\s*=\s*(['"])(.*?)\2/g)].map(m=>[m[1],m[3]]));
  let nextUrl=next?.href||null;
  // pageLink(3) means next page, not page number 3. Use the observed list filters.
  if(next && /^javascript:pageLink\(3\)/i.test(next.getAttribute('href')||'')){
    const page=Number(filters.page),count=Number(filters.page_count);
    if(Number.isInteger(page)&&Number.isInteger(count)&&page<count){
      const target=new URL(location.href);
      for(const key of ['sort_by','sort_order','from','send_type','lost','date','give_type','keyword','showtype','page_size'])if(key in filters)target.searchParams.set(key,filters[key]);
      target.searchParams.set('page',String(page+1));nextUrl=target.href;
    }else if(page>=count)nextUrl=null;
  }
  if(entries[0])entries[0].pagination={page:filters.page,pageCount:filters.page_count,pageSize:filters.page_size,next:nextUrl};
  const text = clean(document.body.innerText);
  const total = text.match(/(?:总计|共|总共)\s*(\d+)\s*(?:个|条)?\s*(?:记录|优惠券)/)?.[1];
  return {entries, next:nextUrl, total: total ? Number(total) : null};
}

globalThis.couponReader={extractForm,discoverList};
