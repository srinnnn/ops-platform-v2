import {callEngine} from './engine-client.js';
const $=id=>document.getElementById(id);
const label={platform_row:'后台原始行',brand_row:'品牌原始行',sku_id:'SKUID',sap:'原表SKU',style:'款号',color:'颜色',specification:'规格值',product_name:'商品名称',platform_price:'后台活动价',brand_price:'品牌基准价',difference:'差额',status:'结果',reason:'处理依据',message:'问题说明',row:'来源行',source:'来源',key:'编码',code:'商品编码',description:'商品描述',counterpart_rows:'对照行',product_ids:'商品ID',coupon:'优惠券',coupon_id:'优惠券ID',style_count:'款号数',brand_rows:'原表行',products:'后台商品',item:'核对项目',expected:'正确说明',actual:'后台说明',task_id:'任务ID',task_name:'任务名称',brand_date:'品牌排期日期',web_start:'网页开始时间',web_end:'网页结束时间',brand_speech:'品牌参考文案',web_speech:'网页参考文案',date_equal:'日期核对',speech_equal:'文案核对',reasons:'问题原因',price_source:'价格来源',source_sheet:'品牌工作表',source_column:'品牌价格列',source_rows:'品牌原始行',master_row:'大表原始行',master_specification:'大表规格编码',notices:'补充提示',material:'完整款色编码',platform_price_raw:'后台价格原文',brand_price_raw:'品牌价格原文',severity:'提示等级',category:'问题类型',result_row:'对应后台行',target_id:'对应记录',name:'名称',id:'ID',page:'采集页码',pages:'采集页数',total:'合计',sheet:'工作表',column:'价格列',header:'价格列表头',samples:'价格样例',visible_rows:'可见商品行数',hidden_rows_excluded:'隐藏未参与行数',distinct_codes:'唯一款色编码数',invalid_codes:'无效编码行数',scope:'本次范围',coverage_rule:'商品覆盖规则',rule_version:'规则版本',sha256:'文件校验值',sap_text:'款色编码',value:'价格',module:'复核功能',platform_rows:'后台记录',brand_rows_count:'品牌记录',processed:'已处理',not_processed:'未处理',counts:'结果数量',quantity_check:'数量结论',missing_styles:'缺失款号',extra_styles:'额外款号',engine_status:'引擎处理结论',matching_mode:'匹配方式',review_scope:'复核范围',comparison:'价格口径',coupons:'两张券汇总',rule_counts:'使用规则结果',direction:'核对方向',brand_styles:'原表款号数',source1_rows:'原表1行数',source2_rows:'原表2行数',master_rows:'大表行数',compared_rows:'已核价行数',skipped_no_price:'无活动价跳过',price_source_counts:'价格来源数量',collection_complete:'网页采集完整',date_rule:'日期口径',brand_selection:'品牌列选择',scope_value:'商品券范围',day:'日期',group:'区域',speech:'参考文案',start:'开始时间',end:'结束时间',errors:'问题',uid:'记录标识'};
Object.assign(label,{match_method:'匹配方式',backend_code_original:'后台原始商品编码',recovered_product_code:'补齐的编码或款号',backend_name:'后台商品名称',master_name:'大表商品名称',name_match:'商品名称核验',recovery_source:'补齐来源',identity_error:'身份核验问题',product_id:'商品ID',product_code:'用于匹配的商品编码',identity_check:'商品身份核验'});
const datasetNames={style_records:'商品款号核对',records:'逐条结果',backend_records:'后台商品',mapping_records:'大表转换依据',overlap_records:'价格来源重叠',brand_only:'仅原表记录',rule_records:'券金额与门槛核对',sources:'品牌排期',source_rows:'排期原始行'};
Object.assign(label,{brand_sheet:'原表工作表',source1_saved_sap:'原表1选择与SAP读取',header_row:'表头行',price_column:'价格列',price_header:'价格列表头',price_rows:'价格行数',price_samples:'价格样例',invalid_prices:'无效金额行数',formula_rows:'SAP公式行数',valid_saved_results:'有效已保存SAP结果',invalid_saved_results:'无效SAP结果'});
let data={},meta={},module='',dataset='records',rows=[],issues=[],page=0,issuePage=0,selected=null,selectedIssue=null;
const el=(tag,value,cls)=>{const node=document.createElement(tag);if(value!==undefined)node.textContent=String(value);if(cls)node.className=cls;return node;};
const present=v=>v!==null&&v!==undefined&&v!=='';
const plain=v=>v===true?'一致':v===false?'不一致':Array.isArray(v)?v.map(plain).join('、'):v&&typeof v==='object'?Object.entries(v).map(([k,n])=>(label[k]||k)+'：'+plain(n)).join('；'):present(v)?String(v):'—';
function level(value){const s=String(value||'');return /不一致|差异|冲突|错误|无效|缺失|未找到|未匹配|额外|失败/.test(s)?'bad':/待确认|未完成|未执行|不适用/.test(s)?'wait':/一致|匹配|通过|跳过/.test(s)?'good':'';}
// Retired module labels below are used only when viewing its existing history.
function title(key){if(module==='fixed-price'&&data.summary?.price_selection&&['platform_price','brand_price'].includes(key))return data.summary[key];if(key==='style'&&module==='membership')return '商品款号';if(key==='backend_rows')return '后台原始行';if(key==='sap')return module==='fixed-price'?'原表SKU':module==='wechat'?'品牌SAP':'款色编码';if(key==='platform_price')return module==='fixed-price'?'后台一口价':module==='wechat'?'活动报名价':'后台活动价';if(key==='brand_price')return module==='fixed-price'?'D11申请价':module==='wechat'?'品牌所选列价格':'品牌基准价';return label[key]||key;}
function formatted(key,value){return ['platform_price','brand_price','difference'].includes(key)&&present(value)&&Number.isFinite(Number(value))?Number(value).toFixed(2):plain(value);}
function detail(fields,heading='复核详情'){
  const root=$('detail');root.replaceChildren(el('h3',heading));
  const grid=el('dl',undefined,'detail-fields');
  for(const [key,value]of Object.entries(fields)){
    if(!present(value)||['browser_module','uid','target_id','sha256'].includes(key))continue;
    const item=el('div',undefined,['brand_speech','web_speech','expected','actual','reason','reasons','message'].includes(key)?'wide':'');
    item.append(el('dt',title(key)),el('dd',formatted(key,value)));grid.append(item);
  }
  root.append(grid);
}
export function showPreview(value){detail(value,'品牌原表预览');}
export function clearResults(){data={};rows=[];issues=[];selected=null;selectedIssue=null;$('result-section').hidden=true;$('issues-list').replaceChildren();$('issue-count').textContent='尚未开始复核';$('issue-page').replaceChildren();$('issue-filter').replaceChildren(new Option('全部',''));$('detail').replaceChildren(el('p','选择一条结果或异常，查看原始行、双方数值及问题原因。','empty'));}
function available(){const lists=Object.entries(data).filter(([k,v])=>k!=='issues'&&Array.isArray(v)&&v.some(x=>x&&typeof x==='object'));return module==='membership'?lists.sort(([a],[b])=>Number(b==='style_records')-Number(a==='style_records')):lists;}
function normalizeIssues(){
  const entries=[];
  for(let issue of data.issues||[]){
    let target;
    if(module==='membership'&&issue.category==='后台未找到'){
      const row=(data.style_records||[]).find(r=>r.style===issue.key);if(row)target={dataset:'style_records',row};
    }
    if(!target&&issue.target_id){for(const [key,values]of available()){const row=values.find(r=>r.uid===issue.target_id);if(row){target={dataset:key,row};break;}}}
    if(!target&&issue.result_row!=null){const hits=(data.records||[]).filter(r=>r.platform_row===issue.result_row);if(hits.length===1)target={dataset:'records',row:hits[0]};}
    // Clarify historical and new blank-code alerts without altering engine data
    // or relaxing the product-code + product-ID matching rule.
    if(module==='membership'&&issue.category==='后台编码无效'&&target?.dataset==='backend_records'&&String(target.row.code??'').trim()===''){
      issue={...issue,category:'后台商品编码为空',message:`后台导出表 ${issue.source||target.row.source||''} 第${issue.row??target.row.row}行的商品编码为空。请检查该行的商品编码列；当前规则需要商品编码和商品ID共同匹配，不能仅凭商品ID判定一致。`};
    }
    entries.push({issue,target});
  }
  // Some engines expose row statuses without a separate issues array. Include
  // all such rows, without duplicating explicit issues linked to the same row.
  for(const key of ['records','backend_records','rule_records'])for(const row of data[key]||[]){
    // Membership issues are already grouped once per product by the engine.
    // Raw brand color rows remain available only for tracing, not new alerts.
    if(module==='membership'&&Array.isArray(data.issues))continue;
    if(!['bad','wait'].includes(level(row.status)))continue;
    if(entries.some(e=>e.target?.row===row))continue;
    entries.push({issue:{category:row.kind==='usage_rule'?'使用规则'+row.status:row.status,source:row.source||row.coupon||row.task_name||'后台',row:row.platform_row??row.row,key:row.sap||row.code||row.style||row.coupon_id||row.task_id||'',message:row.reason||plain(row.reasons)||row.status},target:{dataset:key,row}});
  }
  return entries;
}
export function renderResults(result,location,context={}){
  data=result;meta=context;module=data.browser_module||context.module||'';dataset='records';page=0;issuePage=0;selected=null;selectedIssue=null;
  const exportButton=$('export-exceptions');exportButton.hidden=!['direct','membership','fixed-price'].includes(module);exportButton.disabled=false;
  $('export-exceptions-status').textContent='';
  exportButton.onclick=async()=>{
    const snapshot=data,metadata=meta;exportButton.disabled=true;$('export-exceptions-status').textContent='正在生成全部异常明细…';
    try{
      const result=await callEngine({operation:'exceptions-export',result:{...snapshot,browser_module:module},context:metadata});
      const bytes=Uint8Array.from(atob(result.data),c=>c.charCodeAt(0));
      const url=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
      const link=document.createElement('a');link.href=url;link.download=result.filename;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
      if(data===snapshot)$('export-exceptions-status').textContent=`已生成：${result.count}条异常结果、${result.issues}条引擎提示（可能涉及同一问题）。`;
    }catch(error){if(data===snapshot)$('export-exceptions-status').textContent='导出失败：'+error.message;}
    finally{if(data===snapshot)exportButton.disabled=false;}
  };
  if(module==='membership'&&Array.isArray(result.summary?.style_results))data={...result,style_records:result.summary.style_results};
  $('result-section').hidden=false;$('result-status').textContent=data.summary?.status||'未完成';$('result-status').parentElement.classList.toggle('warn',['bad','wait'].includes(level(data.summary?.status)));
  const s=data.summary||{},counts=s.counts||{};const pieces=[];
  if(present(s.platform_rows))pieces.push('后台 '+s.platform_rows);if(present(s.processed))pieces.push('已处理 '+s.processed);
  pieces.push(...Object.entries(counts).map(([k,v])=>k+' '+v));if(s.quantity_check)pieces.push('数量：'+s.quantity_check);
  if(module==='membership'){
    pieces.splice(0,pieces.length,...[['品牌应参加',s.brand_style_count],['后台已覆盖',s.backend_style_count],['一致',s.matched_style_count],['未找到',s.missing_style_count],['额外商品',s.extra_style_count]].filter(([,v])=>present(v)).map(([k,v])=>k+' '+v+' 款'));
    pieces.push('后台记录 '+s.platform_rows+' 行','后台待确认 '+(s.mapping_failed_products??0)+' 行');
    if(s.quantity_check)pieces.push('数量结论：'+s.quantity_check);
  }
  if(module==='coupon'){
    pieces.splice(0,pieces.length,'原表应覆盖 '+(s.brand_styles??'—')+' 款（JDE Style已去重）');
    for(const coupon of s.coupons||[]){
      pieces.push(coupon.coupon+'：'+(coupon.mode==='全部商品'?(String(s.rule_version||'').startsWith('coupon-selected-column-')?'全部商品，覆盖原表款号':'全部商品，商品清单跳过'):
        '已找到 '+coupon.matched_styles+' / '+coupon.brand_styles+' 款，缺失 '+coupon.missing_styles+' 款，待确认 '+coupon.unresolved_styles+' 款；无法识别 '+coupon.unrecognized_products+' 条')+
        (coupon.rule_status?'；券金额与门槛 '+coupon.rule_status:s.rule_version==='coupon-selected-column-name-suffix-v1'?'':'；使用规则 待确认'));
    }
  }
  if(module==='fixed-price'&&s.price_selection)pieces.push('核对价格：'+s.platform_price+' ↔ '+s.brand_price);
  if(module==='fixed-price'&&s.brand_sheet)pieces.push('原表工作表：'+s.brand_sheet);
  $('result-counts').textContent=pieces.join(' | ')||'请选择下方结果查看详情';$('task-location').textContent=location;
  if(module==='coupon')$('result-counts').textContent=pieces.join('\n');
  $('search').value='';$('dataset')?.remove();const select=el('select');select.id='dataset';select.setAttribute('aria-label','结果清单');
  for(const [key,values]of available()){
    const name=module==='membership'&&key==='records'?'品牌原始颜色行':module==='membership'&&key==='backend_records'?'后台原始记录':datasetNames[key]||key;
    select.append(new Option(name+'（'+values.length+(key==='style_records'?'款':'行')+'）',key));
  }
  dataset=select.value||'records';rows=data[dataset]||[];
  select.onchange=()=>{dataset=select.value;rows=data[dataset]||[];page=0;selected=null;renderTable();};$('search').before(select);
  issues=normalizeIssues();const categories=[...new Set(issues.map(e=>e.issue.category||'需关注'))];
  $('issue-filter').replaceChildren(new Option('全部',''),...categories.map(c=>new Option(c,c)));
  $('issue-filter').onchange=()=>{issuePage=0;renderIssues();};renderTable();renderIssues();
  if(issues.length)selectIssue(module==='membership'?(issues.find(e=>e.target?.dataset==='style_records')||issues[0]):issues[0]);else detail(s,'任务汇总');
}
function schema(){
  const keys=new Set(rows.flatMap(r=>Object.keys(r)));
  let desired;
  if(dataset==='style_records')desired=['style','brand_rows','backend_rows','status'];
  else if(dataset==='records'&&keys.has('platform_price'))desired=['platform_row','sap','specification','platform_price','brand_price','difference','status'];
  else if(keys.has('task_name'))desired=['task_name','brand_date','web_start','web_end','status'];
  else if(dataset==='rule_records')desired=['coupon','expected','actual','status'];
  else if(keys.has('coupon'))desired=['coupon','style','status','reason'];
  else if(keys.has('counterpart_rows'))desired=['row','code','description','counterpart_rows','status'];
  else desired=['platform_row','master_row','row','sku_id','code','style','sap','material','specification','source','source_rows','status','reason'];
  const chosen=desired.filter(k=>keys.has(k));return chosen.length?chosen:[...keys].slice(0,8);
}
export function searchResults(){page=0;renderTable();}
function pagination(container,current,total,change,count){const before=el('button','上一页'),after=el('button','下一页');before.disabled=current===0;after.disabled=current>=total-1;before.onclick=()=>change(current-1);after.onclick=()=>change(current+1);container.replaceChildren(before,el('span',`${count} 条 · ${current+1} / ${total} 页`),after);}
function renderTable(){
  const q=$('search').value.trim().toLowerCase(),filtered=rows.filter(row=>!q||JSON.stringify(row).toLowerCase().includes(q)),total=Math.max(1,Math.ceil(filtered.length/100));page=Math.min(page,total-1);
  const keys=schema(),head=el('tr');for(const key of keys)head.append(el('th',key==='platform_row'?'行':key==='row'?'来源行':title(key)));$('result-table').tHead.replaceChildren(head);
  const body=$('result-table').tBodies[0];body.replaceChildren();
  for(const row of filtered.slice(page*100,(page+1)*100)){
    const tr=el('tr',undefined,level(row.status));tr.tabIndex=0;tr.classList.toggle('selected',row===selected);tr.setAttribute('aria-selected',String(row===selected));
    if(row.platform_row!=null)tr.dataset.sourceRow=row.platform_row;
    for(const key of keys){const td=el('td',formatted(key,row[key]));td.dataset.key=key;tr.append(td);}
    const show=()=>{selected=row;for(const item of body.children){const active=item===tr;item.classList.toggle('selected',active);item.setAttribute('aria-selected',String(active));}showRecord(row);};
    tr.onclick=show;tr.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();show();}};body.append(tr);
  }
  if(!filtered.length){const tr=el('tr'),td=el('td','当前没有匹配的结果','empty');td.colSpan=Math.max(1,keys.length);tr.append(td);body.append(tr);}
  pagination($('result-page'),page,total,next=>{page=next;renderTable();},filtered.length);
}
function showRecord(row,issue){
  if(!issue)issue=issues.find(entry=>entry.target?.row===row&&entry.issue.category==='后台商品编码为空')?.issue;
  const value={};if(issue){value.severity=issue.severity||'提示';value.category=issue.category;value.source=issue.source;if(issue.row!=null)value.row=issue.row;}
  const keys=['platform_row','source','row','sap','code','style','product_name','description','specification','sku_id','product_ids','coupon','coupon_id','item','task_name','task_id','platform_price','brand_price','difference','brand_row','brand_rows','backend_rows','price_source','source_sheet','source_column','source_rows','master_row','master_specification','counterpart_rows','brand_date','web_start','web_end','date_equal','speech_equal','brand_speech','web_speech','expected','actual','status','reason','reasons','notices','products'];
  for(const key of keys)if(present(row[key]))value[key]=row[key];
  if(issue?.category==='后台商品编码为空'){
    value.code='（空）';
    value.reason='后台商品编码为空，无法按商品编码和商品ID共同匹配，需核实后台导出表对应行。';
  }
  if(issue?.message)value.message=issue.message;
  detail(value,row.status||issue?.category||'复核详情');
}
function issueTime(entry){const raw=entry.issue.time||entry.issue.timestamp||meta.finished_at||meta.started_at;return typeof raw==='string'?(raw.match(/\d{2}:\d{2}:\d{2}/)?.[0]||raw):'—';}
function selectIssue(entry){
  selectedIssue=entry;
  if(entry.target){
    dataset=entry.target.dataset;rows=data[dataset]||[];$('dataset').value=dataset;$('search').value='';selected=entry.target.row;page=Math.max(0,Math.floor(rows.indexOf(selected)/100));renderTable();
    const chosen=$('result-table').querySelector('tr.selected');chosen?.scrollIntoView({block:'nearest',inline:'nearest'});
    showRecord(entry.target.row,entry.issue);
  }else detail(entry.issue,entry.issue.category||'异常详情');
  renderIssues();
}
function renderIssues(){
  const filter=$('issue-filter').value,filtered=issues.filter(e=>!filter||e.issue.category===filter),total=Math.max(1,Math.ceil(filtered.length/100));issuePage=Math.min(issuePage,total-1);
  $('issue-count').textContent=`共 ${issues.length} 条提示 · 当前显示 ${filtered.length} 条`;
  const body=$('issues-list');body.replaceChildren();
  for(const entry of filtered.slice(issuePage*100,(issuePage+1)*100)){
    const {issue}=entry,tr=el('tr',undefined,level(issue.category)||'wait');tr.tabIndex=0;tr.classList.toggle('selected',entry===selectedIssue);tr.setAttribute('aria-selected',String(entry===selectedIssue));
    tr.append(el('td',issueTime(entry)),el('td',issue.category||'需关注'),el('td',[issue.source,present(issue.row)?'第'+issue.row+'行':'',issue.key].filter(Boolean).join(' / ')||'详见问题原因'));
    tr.onclick=()=>selectIssue(entry);tr.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();selectIssue(entry);}};body.append(tr);
  }
  if(!filtered.length){const tr=el('tr'),td=el('td',issues.length?'当前类型没有提示。':'未发现引擎报告的异常。','empty');td.colSpan=3;tr.append(td);body.append(tr);}
  pagination($('issue-page'),issuePage,total,next=>{issuePage=next;renderIssues();},filtered.length);
}
