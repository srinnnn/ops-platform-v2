(function(){
  'use strict';
  const $=s=>document.querySelector(s), C=SalesCore, PAGE_SIZE=30;
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const num=n=>n.toLocaleString('zh-CN');
  const cash=n=>(n/100).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
  let rules=structuredClone(C.DEFAULT_RULES),result=null,book=null,matrix=null,fileName='',active='products',page=1,version=0,busy=false;
  let options={missingSku:'name',points:'exclude'};
  try{const o=JSON.parse(localStorage.getItem('sales-options-v1'));if(o&&['name','exclude'].includes(o.missingSku)&&['exclude','include'].includes(o.points))options=o;}catch{}
  try { const r=JSON.parse(localStorage.getItem('sales-region-rules-v1')); if(r&&C.REGIONS.every(k=>Array.isArray(r[k])&&r[k].every(v=>typeof v==='string')))rules=r; } catch{}
  function animate(el){if(!matchMedia('(prefers-reduced-motion: reduce)').matches)el.animate([{opacity:.45,transform:'translateY(5px)'},{opacity:1,transform:'none'}],{duration:220,easing:'cubic-bezier(.16,1,.3,1)'});}
  function notify(message,error=false){$('#notice').hidden=!message;$('#notice').textContent=message;$('#notice').classList.toggle('error',error);}
  function setBusy(value){busy=value;$('#choose').disabled=value;$('#sheet').disabled=value;$('#export').disabled=value||!result?.products.length;}
  function filtered(){
    if(!result)return [];
    return C.selectProducts(result.products,{query:$('#search').value,region:$('#region').value,storeType:$('#store-type').value});
  }
  function stats(){
    $('#stat-money').textContent=result?'¥ '+cash(result.total.cents):'—';
    $('#stat-qty').textContent=result?num(result.total.qty):'—';
    $('#stat-products').textContent=result?num(result.products.length):'—';
    $('#stat-rows').textContent=result?`${num(result.included.length)} / ${num(result.excluded.length)}`:'—';
    $('#stat-note').textContent=result?`原表 ${num(result.sourceRows)} 行${result.invalidRows?' · 另有 '+result.invalidRows+' 行待检查':''}`:'上传后显示统计范围';
    $('#review-count').textContent=result?result.excluded.length+result.issues.length:0;
  }
  function render(){
    const products=filtered(),region=$('#region').value,storeType=$('#store-type').value,query=$('#search').value.trim().toLowerCase();
    let records=[],heads=[],rowHtml;
    if(active==='products'){
      records=products; heads=['排名','货号','商品名称','销售件数','实收金额','区域销量说明'];
      rowHtml=(p,i)=>`<td class="rank">${i+1}</td><td><button class="sku-btn" data-product="${esc(p.key)}">${esc(p.sku||"待补充")}</button></td><td class="product-name">${esc(p.name)}${p.names.length>1?'<br><span class="small-note">同货号含 '+p.names.length+' 个商品名称，已合并</span>':''}</td><td class="num">${num(p.qty)}</td><td class="num money">${cash(p.cents)}</td><td class="sales-description">${esc(C.salesDescription(p))}</td>`;
    }else if(active==='stores'){
      records=products.flatMap(p=>p.channels.map(c=>({...c,key:p.key,sku:p.sku,product:p.name})));
      heads=['货号','商品名称','销售区域','门店类型','销售件数','实收金额'];
      rowHtml=r=>`<td><button class="sku-btn" data-product="${esc(r.key)}">${esc(r.sku||'待补充')}</button></td><td class="product-name">${esc(r.product)}</td><td>${esc(r.region)}</td><td>${esc(r.storeType)}</td><td class="num">${num(r.qty)}</td><td class="num money">${cash(r.cents)}</td>`;
    }else if(active==='colors'){
      records=products.flatMap(p=>p.details.map(d=>({...d,key:p.key,sku:p.sku,product:p.name})));
      heads=['货号','商品名称','销售区域','门店类型','色号','销售件数','实收金额'];
      rowHtml=r=>`<td><button class="sku-btn" data-product="${esc(r.key)}">${esc(r.sku||"待补充")}</button></td><td class="product-name">${esc(r.product)}</td><td>${esc(r.region)}</td><td>${esc(r.storeType)}</td><td>${esc(r.code||'—')}</td><td class="num">${num(r.qty)}</td><td class="num money">${cash(r.cents)}</td>`;
    }else{
      records=result?[...result.excluded.map(r=>({...r,type:'已排除',reason:r.reasons.join('、')})),...result.issues].filter(r=>(!query||(r.sku+' '+r.name).toLowerCase().includes(query))&&(!region||C.regionFor(r.store,rules)===region)&&(!storeType||C.storeTypeFor(r.store)===storeType)).sort((a,b)=>a.row-b.row):[];
      heads=['原表行号','处理结果','货号','商品名称','原因','商品数量','原始实收'];
      rowHtml=r=>`<td>${r.row}</td><td class="${r.type==='已排除'?'':'warn'}">${esc(r.type)}</td><td>${esc(r.sku||'—')}</td><td class="product-name">${esc(r.name||'—')}</td><td>${esc(r.reason)}</td><td class="num">${esc(r.quantityRaw)}</td><td class="num">${esc(r.amountRaw)}</td>`;
    }
    const pages=Math.ceil(records.length/PAGE_SIZE);page=Math.max(1,Math.min(page,pages||1));
    $('#empty').hidden=!!records.length;$('#table-wrap').hidden=!records.length;
    if(!records.length){$('#empty h2').textContent=!result?'从一份订单表开始':active==='review'?'当前没有核对记录':'没有符合条件的商品';$('#empty p').innerHTML=!result?'自动合并尺码，保留货号与色号。<br>点击商品，即可查看各区域的颜色销售明细。':result.products.length?'可以清空搜索或切换区域查看。':'请查看“数据核对”，了解记录被排除或未计入的原因。';}
    $('#table-head').innerHTML='<tr>'+heads.map(h=>`<th class="${['销售件数','实收金额','东区','南区','北区','HQ','待归区','商品数量','原始实收'].includes(h)?'num':''}">${h}</th>`).join('')+'</tr>';
    $('#table-body').innerHTML=records.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE).map((r,i)=>'<tr>'+rowHtml(r,(page-1)*PAGE_SIZE+i)+'</tr>').join('');
    $('#result-count').textContent=result?`${records.length} ${active==='products'?'款商品':'条记录'}`:'等待导入';
    $('#page-info').textContent=`${pages?page:0} / ${pages}`;$('#prev').disabled=page<=1;$('#next').disabled=page>=pages;
    $('#table-hint').textContent=!result?'只保留分析所需字段，不展示顾客个人信息':active==='review'?'核对表可能含同一行的多项提示；上方计入 / 排除按原始行数计数。':((region||storeType)?`当前显示${region||'全部区域'}／${storeType||'全部类型'}的销量和金额；`:'点击货号查看区域、门店类型与颜色；')+'顶部指标及导出均为整表结果。';
    $('#export').disabled=busy||!result?.products.length;
  }
  function process(){
    result=C.analyze(matrix,rules,options);page=1;stats();render();
    const pending=result.included.filter(r=>r.region==='待归区').length;
    const untyped=result.included.filter(r=>r.storeType==='待分类').length;
    notify(`已完成：读取 ${result.sourceRows} 行，计入 ${result.included.length} 行，按规则排除 ${result.excluded.length} 行。缺货号${options.missingSku==='name'?'按名称暂列':'不计入'}，纯积分${options.points==='include'?'计入销量':'不计入'}。${result.invalidRows?'另有 '+result.invalidRows+' 行数据异常未计入，请查看“数据核对”。':''}${pending?'有 '+pending+' 行已计入但待归区，可在“区域规则”中补充。':''}`,!!result.invalidRows);
    animate($('.stats'));
    if(untyped)$('#notice').textContent+=` 有 ${untyped} 行门店类型待分类，已计入总额，请查看“数据核对”。`;
  }
  async function loadSheet(ticket){
    setBusy(true);result=null;stats();render();notify('正在读取工作表并汇总…');
    try{const next=await book.rows(book.sheets[Number($('#sheet').value)]);if(ticket!==version)return;matrix=next;process();}
    catch(e){if(ticket!==version)return;matrix=null;result=null;stats();render();notify(e.message||'读取失败，请检查文件。',true);}
    finally{if(ticket===version)setBusy(false);}
  }
  async function loadFile(file){
    if(!file)return;
    const ticket=++version;result=null;book=null;matrix=null;page=1;stats();render();$('#sheet-bar').hidden=true;
    if(!/\.xlsx$/i.test(file.name)){notify('仅支持 .xlsx 文件。请在 Excel 中另存为 .xlsx 后上传。',true);setBusy(false);return;}
    if(file.size>30*1024*1024){notify('文件超过 30 MB，请按时间范围拆分导出后上传。',true);setBusy(false);return;}
    fileName=file.name;$('#file-title').textContent=file.name;$('#file-meta').textContent=`${(file.size/1024).toFixed(1)} KB · 新文件会替换当前分析，不会累加`;$('#choose').textContent='更换文件';setBusy(true);notify('正在解析 Excel，请稍候…');
    try{const parsed=await ExcelIO.read(await file.arrayBuffer());if(ticket!==version)return;book=parsed;if(!book.sheets.length)throw new Error('文件中没有可读取的工作表。');$('#sheet').innerHTML=book.sheets.map((s,i)=>`<option value="${i}">${esc(s.name)}</option>`).join('');$('#sheet-bar').hidden=book.sheets.length<2;$('#search').value='';$('#region').value='';$('#store-type').value='';await loadSheet(ticket);}
    catch(e){if(ticket===version){notify(e.message||'文件读取失败，请重新导出。',true);setBusy(false);}}
  }
  $('#choose').onclick=()=>$('#file').click();$('#file').onchange=e=>{loadFile(e.target.files[0]);e.target.value='';};
  const drop=$('#drop-zone');for(const type of ['dragenter','dragover'])drop.addEventListener(type,e=>{e.preventDefault();drop.classList.add('drag');});for(const type of ['dragleave','drop'])drop.addEventListener(type,e=>{e.preventDefault();drop.classList.remove('drag');});drop.addEventListener('drop',e=>{if(e.dataTransfer.files.length!==1){notify('请每次选择一个文件，新文件会替换当前分析。',true);return;}loadFile(e.dataTransfer.files[0]);});
  $('#sheet').onchange=()=>loadSheet(++version);
  function tab(name){active=name;page=1;document.querySelectorAll('[data-tab]').forEach(b=>{b.setAttribute('aria-selected',String(b.dataset.tab===name));b.tabIndex=b.dataset.tab===name?0:-1;});$('#data-panel').setAttribute('aria-labelledby','tab-'+name);render();animate($('#data-panel'));}
  const tabs=[...document.querySelectorAll('[data-tab]')];tabs.forEach((b,i)=>{b.onclick=()=>tab(b.dataset.tab);b.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();const n=e.key==='Home'?0:e.key==='End'?tabs.length-1:(i+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;tabs[n].focus();tab(tabs[n].dataset.tab);}};});
  $('#search').oninput=()=>{page=1;render();};$('#region').onchange=()=>{page=1;render();};$('#store-type').onchange=()=>{page=1;render();};$('#clear-filters').onclick=()=>{$('#search').value='';$('#region').value='';$('#store-type').value='';page=1;render();};$('#prev').onclick=()=>{page--;render();};$('#next').onclick=()=>{page++;render();};
  $('#table-body').onclick=e=>{const b=e.target.closest('[data-product]');if(!b)return;const p=result.products.find(p=>p.key===b.dataset.product);$('#detail-sku').textContent='货号 '+(p.sku||'待补充（按名称暂列）');$('#detail-name').textContent=p.name;$('#detail-summary').innerHTML=`<span>全区域销量 <b>${num(p.qty)} 件</b></span><span>实收金额 <b>¥ ${cash(p.cents)}</b></span>`;$('#detail-body').innerHTML=p.details.map(d=>`<tr><td>${esc(d.region)}</td><td>${esc(d.storeType)}</td><td>${esc(d.code||'—')}</td><td class="num">${num(d.qty)}</td><td class="num">${cash(d.cents)}</td></tr>`).join('');$('#detail-channels').innerHTML=p.channels.map(c=>`<div><span>${esc(c.region)}／${esc(c.storeType)}</span><b>${num(c.qty)} 件</b><small>¥ ${cash(c.cents)}</small></div>`).join('');$('#detail-dialog').showModal();animate($('#detail-dialog'));};
  function showRules(){ $('#missing-sku').value=options.missingSku;$('#points').value=options.points; $('#rule-fields').innerHTML=C.REGIONS.map((r,i)=>`<div class="rule-row"><label for="rule-${i}">${r}</label><input id="rule-${i}" value="${esc(rules[r].join('，'))}" required></div>`).join('');}

  $('#rules-reset').onclick=()=>{$('#missing-sku').value='name';$('#points').value='exclude';C.REGIONS.forEach((r,i)=>$('#rule-'+i).value=C.DEFAULT_RULES[r].join('，'));};
  $('#rules-form').onsubmit=e=>{e.preventDefault();const next=Object.fromEntries(C.REGIONS.map((r,i)=>[r,[...new Set($('#rule-'+i).value.split(/[,，;；\n]/).map(x=>x.trim()).filter(Boolean))]]));if(C.REGIONS.some(r=>!next[r].length)){notify('每个区域至少需要一个匹配关键词。',true);return;}rules=next;options={missingSku:$('#missing-sku').value,points:$('#points').value};let saved=true;try{localStorage.setItem('sales-options-v1',JSON.stringify(options));localStorage.setItem('sales-region-rules-v1',JSON.stringify(rules));}catch{saved=false;}$('#rules-dialog').close();if(matrix){try{process();}catch(e){notify(e.message,true);}}else notify('区域规则已应用，下次导入将使用这些规则。');if(!saved)notify('规则已应用于本次使用，但浏览器不允许保存；关闭页面后需重新设置。');};
  document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>$('#'+b.dataset.close).close());
  $('#export').onclick=async()=>{
    if(!result?.products.length||busy)return;
    $('#export').disabled=true;$('#export').textContent='正在生成…';
    try{
      const sheets=C.exportTables(result.products);
      const blob=await ExcelIO.write(sheets),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=fileName.replace(/\.xlsx$/i,'')+'_款号色号汇总.xlsx';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);notify('汇总文件已生成，仅包含“商品销售汇总”一张工作表。');
    }catch(e){notify('导出失败：'+e.message,true);}finally{$('#export').innerHTML='<span aria-hidden="true">↓</span> 导出汇总 Excel';$('#export').disabled=!result?.products.length;}
  };
  stats();render();
})();
