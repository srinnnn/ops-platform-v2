'use strict';
const $ = id => document.getElementById(id);
let workbook = null, running = false, operation = false, currentJob = null, resumePending = false, operationButton = null, currentResult = null;
const defaults = new Set(['1019-1020  HCO 女装改价', '1021-1022HCO 男装改价']);
const sourceName=value=>value==='DATA_QUERY'?'数据查询':'页面翻页（兼容）';
const words = {MATCH:'一致', MISMATCH:'不一致', UNKNOWN:'未完成', CONFLICT:'存在冲突', CLEAR:'未发现冲突', PENDING:'等待执行', RUNNING:'运行中', COMPLETED:'已完成', PARTIAL:'部分完成', FAILED:'未完成', WAITING_FOR_OPERATOR:'等待手动登录',INTERRUPTED:'异常中断'};
const node = (tag, cls, text) => {const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;};
function notice(message, error=false){$('notice').hidden=false;$('notice').textContent=message;$('notice').className='notice'+(error?' error':'');}
function badge(id,status){const e=$(id);e.textContent=words[status]||status;e.className='badge '+(['MATCH','CLEAR','COMPLETED'].includes(status)?'success':['MISMATCH','CONFLICT','FAILED'].includes(status)?'danger':'warning');}
function selectedSheets(){return [...$('sheets').querySelectorAll('input:checked')].map(x=>x.value);}
function controls(){
 const busy=running||operation;['connect','refresh','workbook','activity-id','brand','baseline-sheet','product-source','retry-page'].forEach(id=>$(id).disabled=busy);$('sheets').disabled=busy;
 let reason='';
 if(running)reason='正在读取当前任务，请等待完成。';
 else if(operation)reason='正在处理当前操作，请稍候。';
 else if(resumePending&&currentJob)reason='可继续读取原任务状态，不会重新提交复核。';
 else if(!workbook)reason='请先选择 Excel 文件。';
 else if(!selectedSheets().length)reason='请至少选择一张有效工作表。';
 else if(!/^P\d+$/.test($('activity-id').value.trim()))reason='活动 ID 应为 P 后接数字，例如 P30811。';
 else if(selectedSheets().includes($('baseline-sheet').value))reason='累计基准必须与当前工作表不同，请调整选择。';
 else reason=sheetFilterUI.invalid();
 $('start').disabled=busy||Boolean(reason&&!resumePending);$('start-hint').textContent=reason||'准备就绪。专用浏览器登录后可复用。';
 $('start').textContent=running?'复核中…':resumePending?'继续查看任务':'开始复核';$('start').setAttribute('aria-busy',String(running));
 for(const [id,label,pending] of [['connect','连接后台','连接中…'],['refresh','从后台读取活动列表','读取中…']]){$(id).textContent=operationButton===id?pending:label;$(id).setAttribute('aria-busy',String(operationButton===id));}
 document.querySelectorAll('.history-open').forEach(e=>e.disabled=busy);
 sheetFilterUI.setBusy(busy);
}
function renderWorkbook(){
 sheetFilterUI.reset();
 $('sheets').replaceChildren(node('legend','', '工作表（可多选）'));
 $('baseline-sheet').replaceChildren(new Option('不使用基准，独立核对所选全表',''));
 if(!workbook)return;
 for(const sheet of workbook.sheets){const label=node('label','sheet-option');const input=node('input');input.type='checkbox';input.value=sheet.name;input.disabled=!sheet.valid;input.checked=sheet.valid&&($('brand').value==='HCO'?sheet.name==='1019-1020  HCO 女装改价':defaults.has(sheet.name));const text=node('span','',sheet.name);text.append(node('small','',sheet.valid?'已识别 Brand / Price Flag / 商品编号':sheet.error));label.append(input,text);$('sheets').append(label);input.addEventListener('change',()=>{sheetFilterUI.sync();controls();});if(sheet.valid)$('baseline-sheet').append(new Option(sheet.name,sheet.name));}
 if($('brand').value==='HCO'&&workbook.sheets.some(s=>s.name==='1016-1018'&&s.valid))$('baseline-sheet').value='1016-1018';
 sheetFilterUI.sync();
}
$('brand').addEventListener('change',()=>{$('brand-rule').textContent='Brand = '+$('brand').value+' · Price Flag = RL';renderWorkbook();$('connection').textContent='后台未连接';$('activity-id').value=$('brand').value==='HCO'?'P30811':'P30330';$('activities').replaceChildren();$('activity-hint').textContent='品牌已切换，请连接对应店铺并选择活动。';$('products').replaceChildren(node('p','empty','品牌已切换，请重新复核。'));$('conflicts').replaceChildren(node('p','empty','请重新检查当前店铺标签。'));badge('product-status','UNKNOWN');badge('conflict-status','UNKNOWN');$('evidence-panel').hidden=true;$('progress-panel').hidden=true;currentJob=null;currentResult=null;$('retry-page-panel').hidden=true;resumePending=false;$('start').textContent='开始复核';history.replaceState(null,'',location.pathname);controls();});
$('baseline-sheet').addEventListener('change',()=>{sheetFilterUI.sync();controls();});
$('filter-preview').addEventListener('click',()=>act(async()=>{
 $('filter-preview-result').textContent='正在预览筛选结果…';let result;
 try{result=await api('/api/workbooks/'+workbook.workbook_id+'/filter-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({brand:$('brand').value,sheets:selectedSheets(),baseline_sheet:$('baseline-sheet').value||null,filters:sheetFilterUI.payload()})});}
 catch(e){$('filter-preview-result').textContent='预览未完成：'+e.message;throw e;}
 $('filter-preview-result').replaceChildren();for(const s of result.sheets)$('filter-preview-result').append(node('p','',s.sheet_name+(s.is_baseline?'（基准）':'')+'：命中 '+s.matched_rows+' 行 / '+s.unique_count+' 个唯一编号；原表 '+s.data_rows+' 行。'));
},'filter-preview'));
async function api(path, options={}){const r=await fetch(path,options);const data=await r.json();if(!r.ok)throw Error(data.message||(typeof data.detail==='string'?data.detail:'请求参数或后台状态无效'));return data;}
async function act(action,buttonId=null){operation=true;operationButton=buttonId;controls();try{await action();}catch(e){notice(e.message,true);}finally{operation=false;operationButton=null;controls();}}
$('workbook').addEventListener('change',()=>act(async()=>{
 workbook=null;const file=$('workbook').files[0];if(!file)return;
 notice('正在读取工作簿和表头…');const form=new FormData();form.append('file',file);
 workbook=await api('/api/workbooks',{method:'POST',body:form});renderWorkbook();
 $('file-hint').textContent=workbook.file_name+' · 已读取 '+workbook.sheets.length+' 张工作表';notice('工作簿已读取。请选择工作表和活动，开始复核。');
}));
$('connect').addEventListener('click',()=>act(async()=>{notice('正在连接专用 Chrome…');const result=await api('/api/session/connect?brand='+$('brand').value,{method:'POST'});$('connection').textContent=result.status==='CONNECTED'?$('brand').value+' 后台已连接':'等待手动登录';notice(result.message,result.status!=='CONNECTED');},'connect'));
$('refresh').addEventListener('click',()=>act(async()=>{notice('正在完整读取活动列表…');const result=await api('/api/activities?brand='+$('brand').value);$('activities').replaceChildren();for(const a of result.activities){const option=node('option');option.value=a.activity_id;option.label=a.name+' · '+a.status;$('activities').append(option);}$('activity-hint').textContent='已读取 '+result.activities.length+' 条活动。';notice('活动列表读取完成。');},'refresh'));
$('activity-id').addEventListener('input',controls);
$('start').addEventListener('click',async()=>{
 if(resumePending){await resume();return;}
 await runReview({workbook_id:workbook.workbook_id,sheets:selectedSheets(),activity_id:$('activity-id').value.trim(),brand:$('brand').value,baseline_sheet:$('baseline-sheet').value||null,filters:sheetFilterUI.payload(),product_source:$('product-source').value});
});
$('retry-page').addEventListener('click',async()=>{
 if(running||operation||!currentResult)return;
 const payload={...currentResult.request,product_source:'PAGE'};
 $('product-source').value='PAGE';await runReview(payload);
});
async function runReview(payload){
 running=true;controls();$('notice').hidden=true;let pollingJob=false;$('retry-page-panel').hidden=true;
 badge('product-status','UNKNOWN');badge('conflict-status','UNKNOWN');
 $('products').replaceChildren(node('p','empty','正在读取本轮活动商品，尚不能判断是否一致。'));
 $('conflicts').replaceChildren(node('p','empty','正在准备本轮标签检查，尚不能判断是否存在冲突。'));
 $('evidence-panel').hidden=true;
 try{const job=await api('/api/reviews',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});currentJob=job.review_id;currentResult=null;resumePending=false;history.replaceState(null,'','?review='+currentJob);pollingJob=true;await poll(currentJob);}
 catch(e){notice(e.message+(pollingJob?'。任务可能仍在运行，可点击“继续查看任务”读取状态。':e.message.includes('文件引用')?'。请重新选择同一文件并确认筛选条件，然后开始新的兼容翻页复核。':''),true);if(pollingJob){resumePending=true;$('start').textContent='继续查看任务';}}
 finally{running=false;controls();}
}
async function resume(){if(!currentJob)return;running=true;controls();try{await poll(currentJob);resumePending=false;$('start').textContent='开始复核';}catch(e){notice(e.message,true);}finally{running=false;controls();}}
async function poll(id){for(;;){const job=await api('/api/reviews/'+id);showJob(job);if(!['PENDING','RUNNING'].includes(job.state)){loadHistory();return;}await new Promise(resolve=>setTimeout(resolve,1200));}}
function metric(label,value){const box=node('div','metric');box.append(node('span','',label),node('strong','',String(value)));return box;}
function codes(title,items){const detail=node('details','code-list');detail.append(node('summary','',title+'（'+items.length+'）'));if(!items.length){detail.append(node('p','hint','无'));return detail;}const search=node('input');search.type='search';search.placeholder='筛选商品编号';search.setAttribute('aria-label',title+'筛选');const list=node('ul');const render=()=>{list.replaceChildren();const filtered=items.filter(x=>x.includes(search.value));for(const code of filtered)list.append(node('li','',code));};search.addEventListener('input',render);detail.append(search,list);render();return detail;}
function showJob(job){
 currentResult=job;
 const source=job.request?.product_source||'PAGE';$('retry-page-panel').hidden=true;
 const brand=job.brand||'ANF';
 if(!workbook&&job.request){$('brand').value=brand;$('brand-rule').textContent='Brand = '+brand+' · Price Flag = RL';$('activity-id').value=job.request.activity_id;$('product-source').value=source;}
 $('progress-panel').hidden=false;$('progress-title').textContent=['PENDING','RUNNING'].includes(job.state)?'正在复核':'本次复核';$('progress').textContent=job.progress;badge('task-state',job.state);
 if(['PENDING','RUNNING'].includes(job.state))return;
 badge('product-status',job.product_check.status);$('products').replaceChildren();$('products').append(node('p','hint','商品采集方式：'+sourceName(source)));if(job.product_progress){const p=job.product_progress;$('products').append(node('p','hint','采集位置：第 '+p.page+' 页 · 已读取 '+p.completed+' / '+(p.total??'未知')+' 条 · 本页额外重试 '+p.retry_count+' 次'));}$('retry-page-panel').hidden=!(source==='DATA_QUERY'&&job.product_check.status==='UNKNOWN'&&job.archive_status!=='FAILED'&&job.errors.some(e=>e.phase==='products'&&e.code!=='INVALID_INPUT'));
 for(const sheet of job.product_check.sheets){const box=node('article','sheet-result');box.append(node('h3','',brand+' · '+sheet.sheet_name));const metrics=node('div','metrics');metrics.append(metric('文件唯一商品',sheet.file_unique_count),metric('后台唯一商品',sheet.backend_unique_count),metric('一致商品',sheet.matched_count),metric('差异商品',sheet.missing_in_activity.length+sheet.extra_in_activity.length));box.append(metrics,node('p','hint','文件数据行 '+sheet.file_data_rows+' · '+brand+' '+(sheet.price_flags||['RL']).join('/')+' 筛选行 '+sheet.file_product_rows+' · 文件重复 '+sheet.file_duplicate_count+' · 后台记录 '+sheet.backend_record_count+' · 后台重复 '+sheet.backend_duplicate_count));const diff=node('div','difference-grid');diff.append(codes('文件有，后台无',sheet.missing_in_activity),codes('后台有，文件无',sheet.extra_in_activity));box.append(diff);if(sheet.stage){const s=sheet.stage;box.append(node('h3','','阶段累计：'+s.baseline_sheet+' → '+sheet.sheet_name),node('p','hint','基准 '+s.baseline_unique_count+' + 本阶段新增 '+s.new_unique_count+' = 累计 '+s.cumulative_unique_count+'；新增已在后台 '+s.matched_new_count+'；基准已在后台 '+s.matched_baseline_count+'。新增标记 '+s.marker_unique_count+'，其中已属基准 '+s.carried_marker_count+'（不重复累加）；基准重复行 '+s.baseline_duplicate_count+'。'),codes('本阶段新增缺失',s.missing_new),codes('历史基准商品缺失',s.missing_baseline));}$('products').append(box);}
 if(!job.product_check.sheets.length)$('products').append(node('p','empty','商品复核未完成，不能判断是否一致。'));
 badge('conflict-status',job.conflict_check.status);$('conflicts').replaceChildren();const c=job.conflict_check;
 if(c.source_activity_count!==undefined)$('conflicts').append(node('p','hint','活动列表 '+c.source_activity_count+' 条 · 有效候选 '+c.candidate_count+' 条 · 已读取详情 '+c.details_read+' 条'));
 for(const conflict of c.conflicts){const card=node('article','conflict-card');card.append(node('h3','', '展示标签：'+conflict.label));for(const a of conflict.activities)card.append(node('p','',a.activity_id+' · '+a.name+' · '+a.status),node('p','hint',a.start+' 至 '+a.end));card.append(node('p','', '重叠区间：'+conflict.overlap_start+' 至 '+conflict.overlap_end));$('conflicts').append(card);}
 if(!c.conflicts.length)$('conflicts').append(node('p','empty',c.status==='CLEAR'?'完整扫描后未发现符合规则的标签时间冲突。':'标签检查未完成，不能判断是否存在冲突。'));
 $('evidence-panel').hidden=false;$('evidence').replaceChildren();for(const [label,value] of [['商品采集方式',sourceName(source)],['品牌 / 店铺',brand+' / '+(job.store||'ANF微信小程序旗舰店')],['活动',job.product_check.activity ? job.product_check.activity.activity_id+' · '+job.product_check.activity.name : (job.request?.activity_id||'未读取')],['展示标签',job.product_check.activity?.label??'未读取'],['活动有效期',job.product_check.activity ? job.product_check.activity.start+' 至 '+job.product_check.activity.end : '未读取'],['文件',job.file_name],['SHA-256',job.file_sha256],['任务 ID',job.review_id],['开始时间',job.started_at||job.created_at],['完成时间',job.finished_at||'未完成'],['证据路径',job.evidence_path||'尚未保存']])$('evidence').append(node('dt','',label),node('dd','',value));if(job.filter_rules?.length){$('evidence').append(node('dt','','文件筛选口径'));const description=job.filter_rules.map(s=>s.sheet_name+'：Price Flag='+s.price_flags.join('/')+(s.columns.length?'；'+s.columns.map(c=>c.header+'='+c.values.map(v=>v.label).join(' / ')).join('，'):'')).join('；');$('evidence').append(node('dd','',description));}if(job.timings){const t=job.timings;$('evidence').append(node('dt','','复核耗时'),node('dd','','文件 '+(t.excel_seconds??'未完成')+' 秒 · 商品 '+(t.products_seconds??'未执行')+' 秒 · 标签 '+(t.conflicts_seconds??'未执行')+' 秒 · 总计 '+(t.total_seconds??'未结束')+' 秒'));}$('errors').replaceChildren();for(const error of job.errors)$('errors').append(node('p','error-item',error.phase+'：'+error.message));
}
let historyPage=1,historyTotal=0,historyLoading=false,logReview=null,logPage=1,logTotal=0,logLoading=false,logReturnFocus=null;
function historyControls(){$('history-prev').disabled=historyLoading||historyPage<=1;$('history-next').disabled=historyLoading||historyPage*20>=historyTotal;for(const id of ['history-search','history-refresh']){$(id).disabled=historyLoading;$(id).setAttribute('aria-busy',String(historyLoading));}$('history-search').textContent=historyLoading?'读取中…':'查询记录';}
async function loadHistory(){
 if(historyLoading)return;historyLoading=true;historyControls();$('history-notice').className='hint';$('history-notice').textContent='正在读取已保存记录…';
 const params=new URLSearchParams({page:historyPage,page_size:20});for(const [id,key] of [['history-brand','brand'],['history-activity','activity_id'],['history-start','start_date'],['history-end','end_date']]){const value=$(id).value.trim();if(value)params.set(key,value);}
 try{const data=await api('/api/reviews?'+params);historyTotal=data.total;$('history-list').replaceChildren();
  $('storage-paths').replaceChildren();for(const [name,value] of [['复核结果',data.storage.reviews_path],['运行日志',data.storage.logs_path]])$('storage-paths').append(node('dt','',name),node('dd','',value));
  for(const item of data.items){const card=node('article','history-item');card.append(node('h3','',item.activity_id?item.activity_id+' · '+(item.brand||'未记录品牌'):item.review_id));
   if(item.record_status==='CORRUPT'){card.append(node('p','error-item',item.message));}
   else{card.append(node('p','hint',(item.created_at||'创建时间未记录')+' · '+item.file_name),node('p','', '采集：'+sourceName(item.product_source||'PAGE')+' · 执行：'+(words[item.state]||item.state)+' · 商品：'+(words[item.product_status]||item.product_status)+' · 标签：'+(words[item.conflict_status]||item.conflict_status)));
    const actions=node('div','history-actions');const open=node('button','secondary history-open','打开结果');open.type='button';open.disabled=running||operation;open.setAttribute('aria-label','打开 '+item.activity_id+' '+(item.created_at||'')+' 的结果');open.addEventListener('click',()=>openHistory(item.review_id));
    const logs=node('button','secondary','查看日志');logs.type='button';logs.addEventListener('click',()=>{logReturnFocus=logs;logReview=item.review_id;logPage=1;$('log-level').value='';$('log-phase').value='';loadLogs();});actions.append(open,logs);card.append(actions);}
   $('history-list').append(card);
  }
  if(!data.items.length)$('history-list').append(node('p','empty','没有符合筛选条件的复核记录。'));
  $('history-page').textContent='第 '+historyPage+' / '+Math.max(1,Math.ceil(historyTotal/20))+' 页，共 '+historyTotal+' 条';$('history-notice').textContent=data.corrupt_count?'发现 '+data.corrupt_count+' 条损坏记录；筛选后未显示的损坏记录也不会被判为通过。':'已读取本机保存记录，不会重新采集后台。';
 }catch(e){$('history-notice').className='hint error-item';$('history-notice').textContent='历史读取失败：'+e.message;}
 finally{historyLoading=false;historyControls();}
}
async function openHistory(id){currentJob=id;resumePending=false;running=true;controls();history.replaceState(null,'','?review='+id);try{await poll(id);$('progress-panel').scrollIntoView({block:'start'});}catch(e){resumePending=true;notice(e.message+'，可继续读取原任务。',true);}finally{running=false;controls();}}
function logControls(){for(const id of ['log-search','log-prev','log-next'])$(id).disabled=logLoading;$('log-prev').disabled=logLoading||logPage<=1;$('log-next').disabled=logLoading||logPage*100>=logTotal;$('log-search').textContent=logLoading?'读取中…':'查询日志';$('log-search').setAttribute('aria-busy',String(logLoading));}
async function loadLogs(){if(!logReview||logLoading)return;logLoading=true;logControls();$('log-panel').hidden=false;$('log-title').textContent='任务日志 · '+logReview;$('log-notice').textContent='读取中…';$('log-notice').className='hint';
 const params=new URLSearchParams({page:logPage,page_size:100});if($('log-level').value)params.set('level',$('log-level').value);if($('log-phase').value)params.set('phase',$('log-phase').value);
 try{const data=await api('/api/reviews/'+logReview+'/logs?'+params);logTotal=data.total;$('log-list').replaceChildren();
  const availability={AVAILABLE:'日志可用。筛选结果 '+data.total+' 条。',EXPIRED:'该任务日志已超过 90 天留存期；复核结果仍长期保留。',NOT_RECORDED:'旧版本未记录运行日志；复核结果仍可查看。',ERROR:'日志读取失败或留存不完整，以下内容可能不完整。'};
  $('log-notice').textContent=availability[data.availability]||'日志状态无法识别';if(data.availability==='ERROR')$('log-notice').className='hint error-item';
  for(const row of data.items)$('log-list').append(node('li','',row.timestamp+' ['+row.level+'] '+row.phase+' · '+row.message));
  if(data.availability==='AVAILABLE'&&!data.items.length)$('log-list').append(node('li','hint','当前筛选条件没有日志。'));
  $('log-page').textContent='第 '+logPage+' / '+Math.max(1,Math.ceil(logTotal/100))+' 页';
 }catch(e){$('log-list').replaceChildren();$('log-notice').className='hint error-item';$('log-notice').textContent='日志读取失败：'+e.message;logTotal=0;}
 finally{logLoading=false;logControls();}
}
$('history-filter').addEventListener('submit',e=>{e.preventDefault();historyPage=1;loadHistory();});$('history-refresh').addEventListener('click',()=>{historyPage=1;loadHistory();});$('history-prev').addEventListener('click',()=>{historyPage--;loadHistory();});$('history-next').addEventListener('click',()=>{historyPage++;loadHistory();});
$('log-filter').addEventListener('submit',e=>{e.preventDefault();logPage=1;loadLogs();});$('log-prev').addEventListener('click',()=>{logPage--;loadLogs();});$('log-next').addEventListener('click',()=>{logPage++;loadLogs();});$('log-close').addEventListener('click',()=>{$('log-panel').hidden=true;logReturnFocus?.focus();});
controls();loadHistory();
const linkedReview = new URLSearchParams(location.search).get('review');
if(linkedReview){
 if(!/^[a-f0-9]{32}$/.test(linkedReview))notice('结果链接中的任务 ID 无效',true);
 else{currentJob=linkedReview;running=true;controls();poll(linkedReview).then(()=>notice('已读取本次任务结果。重新复核需选择文件。')).catch(e=>notice(e.message,true)).finally(()=>{running=false;controls();});}
}
