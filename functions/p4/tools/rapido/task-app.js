import {platformTask,collectorContext,submitCapture} from './brand-capture.js';
import {createIssueHandling,handlingCounts} from './issue-handling.js';
import {DiskTask,isExtension} from './native-records.js?v=issue-handling-20261026';
import {RESULT_HEADERS,matchesResult,appendResultCells} from './result-view.js?v=issue-handling-20261026';
import batch from './current-batch.js';
import {readExcel} from './excel.js?v=season-20261023';
import {reviewPreparation,reviewTransfer} from './task-core.js?v=brand-year-space-20261023';
import {MAPPED_RULE_VERSION} from './mapped-review.js?v=brand-year-space-20261023';
import {readRuleFile,xlsLibrary} from './rules-reader.js?v=product-generator-20261025';
import {generateProducts,generatedHeaders} from './product-generator.js?v=product-generator-20261025';
const $=id=>document.getElementById(id),task=Number(new URLSearchParams(location.search).get('task')),PAGE=80,IPAGE=40;
let report=null,selected=null,page=0,issuePage=0,busy=false,logs=[],names={},isCurrent=false;
let generated=null,generatedInput=false,generationPage=0,diskTask=null;
const title=task===2?'上架前商品信息复核':'上架模板转填复核';
document.title=title+' · RAPIDO 品牌复核工作台';
document.querySelector('h1').textContent=title;document.querySelector('.eyebrow').textContent=`新品上架 / 复核任务 0${task-1}`;
document.querySelector('.intro p').textContent=task===2?'人工映射表 → 从商家编码独立取码 → 对照规则 Excel 核对映射与标题。':'已复核加工表 → 后台导入模板，按 SKU 排查漏行、错列与粘贴错位。';
document.querySelector('.version').textContent='v1.3.1';
// Static markup only. Uploaded values are always inserted using textContent.
const fileInputs=task===2?`<div class="file-grid"><div class="field"><label for="rules-file">规则表（.xls / .xlsx）</label><select id="rules-mode" aria-label="规则来源"><option value="upload">上传规则表</option><option value="builtin">使用已内置规则</option></select><input id="rules-file" type="file" accept=".xls,.xlsx"><small>颜色、尺码、分类 ID 规则；上传后以此文件为依据</small></div><div class="field"><label for="brand-file">品牌表 · 人工映射好的 Excel</label><input id="brand-file" type="file" accept=".xlsx"><small>按表头识别；支持缺年度列、品牌价或吊牌价，可同时包含原始数据</small></div></div><details id="original-data-option"><summary>补充原始 SKU 清单（可选，用于检查遗漏）</summary><div class="field"><label for="target-file">品牌方原始数据</label><input id="target-file" type="file" accept=".xlsx"><small>人工映射文件已含原始数据时不必再选</small></div></details>`:`<div class="file-grid"><div class="field"><label for="brand-file">商品信息模块已复核的加工表</label><input id="brand-file" type="file" accept=".xlsx"><small>选择已复核加工表，按表头识别，不要求工作表名或固定列序</small></div><div class="field"><label for="target-file">后台下载并填好的上架模板</label><input id="target-file" type="file" accept=".xlsx"><small>按 SKU 匹配，不依赖行序</small></div></div>`;
document.querySelector('.work-main > .card').innerHTML=`<h2>01 选择复核文件</h2><div class="batch-note" id="batch-note"></div>${fileInputs}<details id="task-rules"><summary>查看复核范围与规则</summary><div class="rules-body"><div id="rule-description"></div><div id="task-settings"></div></div></details><div class="run-line"><button class="primary" id="run-task">开始复核</button><button id="load-current">载入上次提供的文件快照</button><button id="task-history">上次结果</button><span id="status" role="status" aria-live="polite"></span></div>`;
const node=(tag,value,cls)=>{const e=document.createElement(tag);if(value!=null)e.textContent=value;if(cls)e.className=cls;return e;};
const line=(p,v)=>p.append(node('p',v,'hint'));
if(task===2){
  const card=node('section',null,'card');card.id='product-generation';
  card.innerHTML=`<h2>01 自动生成商品信息</h2><p class="hint">只需提供商品编码、标题、吊牌价。按当前规则生成其余字段；无法确定的内容留空并列待确认，不生成年度。</p><div id="generation-rules"></div><div class="field"><label for="generation-file">三列商品表（.xlsx）</label><input id="generation-file" type="file" accept=".xlsx"><small>编码支持商品编码、商家编码或 SKU；吊牌价保留原值</small></div><div id="generation-settings"></div><div class="run-line"><button id="generate-products" class="primary">生成商品信息</button><button id="use-generated" disabled>使用生成结果复核</button><button id="export-generated" disabled>导出生成表 Excel</button><span id="generation-status" role="status" aria-live="polite">等待选择三列商品表和规则</span></div><div id="generation-preview" hidden><div class="table-scroll"><table><thead id="generation-head"></thead><tbody id="generation-rows"></tbody></table></div><div class="pagination"><button id="generation-prev" disabled>上一页</button><span id="generation-page"></span><button id="generation-next" disabled>下一页</button></div><div id="generation-issues"></div></div>`;
  const reviewCard=document.querySelector('.work-main > .card');reviewCard.before(card);
  reviewCard.querySelector('h2').textContent='02 复核商品信息';
  $('generation-rules').append($('rules-mode').closest('.field'));
  document.querySelector('.intro p').textContent='先用商品编码、标题、吊牌价生成商品信息，再按已确认规则复核；也可直接上传人工映射表复核。';
  document.querySelector('.results').closest('.card').querySelector('h2').textContent='03 逐条复核结果';
}
const d=$('rule-description');
if(task===2){
  const origin=node('p',null,'hint');origin.id='rules-origin';d.append(origin);
  line(d,'D 颜色：商家编码第 10 位；0 与 10 等同。F 尺寸：末尾三位或一位，保留前导零。先检查取码，再检查名称与规格。');
  line(d,'E 颜色2 对照颜色表；G、H 两列尺寸2分别对照尺码表，不能只检查它们是否相同。表内没有的数字服装尺码，按同组已有且连续一致的身高、围度递增规律向后推算，两列分别核对并注明推算依据；规律不明确或对应冲突仍列待确认。');
  line(d,'K 所属分类取商家编码第 5、6 位，M 性别取前两位；L 所属分类2按前两位系列及品目码查商品所属分类id，不能用填错的 K、M 推导正确答案。');
  line(d,'J 标题：删除【新品】，前置卖点加【】，品牌名与年份之间加空格，卖点括号与品牌之间不要求空格；秋季、冬季统一为秋冬，春季、夏季统一为春夏；季节后加新款，去除颜色描述，保留原年份及款式。已有春夏、秋冬或新款不重复添加。');
  line(d,'标题仅检查当前填写内容是否符合已确认规则，不与原始工作表逐字对照、不强制补回原始表额外文字。吊牌价直接采用品牌方给定值，本模块不核对，也不产生价格待确认项。');
  line(d,'已接入 BC / BF 新旧尺码及 CN / CP、VN / VP、CQ / VQ 对应尺码表；其他体系或无法唯一匹配的规格不猜测。');
  const label=node('label','尺码体系 '),s=node('select');s.id='size-mode';for(const [value,t] of [['new','BC / BF 新尺码；RD 按系列与品类匹配'],['old','BC / BF 旧尺码；RD 按系列与品类匹配']]){const o=node('option',t);o.value=value;s.append(o);}label.append(s);$('task-settings').append(label);
  const list=node('details');list.append(node('summary','完整规则工作表清单'));const entries=node('div');entries.id='rule-entries';list.append(entries);d.append(list);
  $('generation-settings').append($('task-rules'));
}else{
  line(d,'按 SKU 匹配 9 个字段：货号、名称、分类 ID、颜色编码、颜色名、尺码编码、尺码规格名、SKU、吊牌价。检查缺失、多出、重复和空 SKU。');
  line(d,'允许人工优化名称：名称有差异时单列待确认，不直接判为转填错误，也不自动判为一致。');
  line(d,'模板新增的 8 个字段单独展示；强制同步库存填 1 的本批业务要求保留待确认。');
  const label=node('label',null,'confirmation'),c=node('input');c.type='checkbox';c.id='allow-title';c.checked=true;label.append(c,node('span','允许优化商品名称，名称差异单列待确认（已确认规则）'));$('task-settings').append(label);
}
document.querySelector('.results thead tr').replaceChildren(...RESULT_HEADERS.map(h=>node('th',h)));
document.querySelector('footer').textContent=`复核任务 0${task-1} · 本机解析 · 不修改原文件 · v1.3.1`;
function showRules(records,name,origin){if(task!==2)return;$('rules-origin').textContent=`当前依据：${origin} / ${name}，完整读取 ${records.length} 张工作表；仅对已接入规则自动判定。`;$('rule-entries').replaceChildren();for(const r of records)line($('rule-entries'),`${r.sheet} · ${r.nrows} 行 × ${r.ncols} 列`);}
function status(t,error=false){$('status').textContent=t;$('status').className=error?'error':'';}
function log(t){if(diskTask)void diskTask.event('执行日志',{message:t}).catch(error=>{const label=$('native-log-status');if(label)label.textContent='本次日志未保存：'+error.message;});logs.push({time:new Date().toLocaleString('zh-CN',{hour12:false}),message:t});$('logs').textContent=logs.map(x=>`[${x.time}] ${x.message}`).join('\n');}
const fmt=v=>v==null||v===''?'—':String(v);
const sourceName=r=>!r.source?'未提供':r.sourceFileRole==='original'?(names.original||names.brand):names.brand;
const where=v=>v?`${v.sheet} / ${v.cell||'第 '+v.row+' 行'}`:'未匹配或来源未提供';
const handling=createIssueHandling({notify:status,onChange:render,persist:async(next,change)=>{
  if(busy)throw new Error('请等待当前任务完成。');
  if(!report)throw new Error('本批结果已变化，请重新复核。');
  const currentReport=report,currentTask=diskTask;
  if(isExtension()&&!currentTask)throw new Error('请先完成本批复核，或从磁盘历史载入任务后再标记。');
  busy=true;
  try{
    const nextLogs=[...logs,{time:new Date().toLocaleString('zh-CN',{hour12:false}),message:`人工处理：${change.key} / ${change.field} · ${change.handled?'已处理或特殊要求，不再提醒':'取消处理，恢复提醒'}`}];
    const payload={report:currentReport,logs:nextLogs,names:{...names},isCurrent,date:new Date().toISOString(),issueHandling:next,diskManifest:currentTask?.manifest};
    if(currentTask)await currentTask.saveHandling(payload,change);
    let cacheWarning=false;
    try{if(globalThis.chrome?.storage?.local)await chrome.storage.local.set({['task'+task]:payload});else localStorage.setItem('review-task'+task,JSON.stringify(payload));}catch(error){if(!currentTask)throw error;cacheWarning=true;}
    if(report===currentReport){logs=nextLogs;$('logs').textContent=logs.map(item=>`[${item.time}] ${item.message}`).join('\n');}
    return {cacheWarning};
  }finally{busy=false;}
}});
function filtered(){const q=$('search').value.toLowerCase().trim(),f=$('filter').value;return(report?.results||[]).filter(r=>matchesResult(r,f,q)&&handling.visible(r));}
function render(){
  const rows=filtered(),pages=Math.max(1,Math.ceil(rows.length/PAGE));page=Math.max(0,Math.min(page,pages-1));$('result-rows').replaceChildren();
  for(const r of rows.slice(page*PAGE,(page+1)*PAGE)){const tr=node('tr');appendResultCells(tr,r,{sourceName:sourceName(r),targetName:names.target,handling});$('result-rows').append(tr);}
  handling.updateSummary(report);const handled=handlingCounts(report?.results||[],handling.records);
  $('empty').hidden=rows.length>0;$('empty').textContent=report?'当前类别没有待处理结果；勾选“显示已处理项”可查看已确认的问题':'选择文件并开始复核，或载入本次文件';$('result-count').textContent=`${rows.length} 条 / 共 ${report?.results.length||0} 条 · 待处理 ${handled.pending} · 已处理 ${handled.handled}`;$('page').textContent=`${page+1} / ${pages}`;$('prev').disabled=!page;$('next').disabled=page>=pages-1;
}
function display(){
  const c=report.counts,errors=c['不一致']+c['缺失']+c['冲突'],primary=report.results.filter(r=>!r.supplemental),pc=Object.fromEntries(['一致','不一致','待确认'].map(s=>[s,primary.filter(r=>r.status===s).length]));
  $('summary').className='card summary '+(errors?'bad':c['待确认']?'wait':'good');
  $('summary-title').textContent=errors?'发现异常，请查看差异及来源':pc['待确认']?'名称或其他字段存在待确认项':c['待确认']?'现有字段一致，补充字段保留待确认':'已检查字段全部一致';
  $('summary-text').textContent=`${report.sourceCount} 个商品 | 来源 ${report.sourceRows} 条 SKU | 待核对 ${report.targetRows} 条 | 匹配 ${report.matchedCount} 条 | 字段检查 ${report.mainCount} 项：一致 ${pc['一致']}，不一致 ${pc['不一致']}，待确认 ${pc['待确认']} | 缺失 ${c['缺失']} | 冲突 ${c['冲突']}`;
  $('summary-meta').textContent=task===2?`按商家编码独立取码；使用${report.sizeMode==='old'?'旧':'新'}尺码体系。${report.hasOriginal?'原始清单仅辅助检查 SKU 遗漏；吊牌价不核对。':'标题按已确认规则检查；吊牌价采用品牌给定值，不参与本模块复核。'}`:`另有 ${report.supplemental} 项补充字段待确认。${report.allowTitle?'允许名称优化；文字差异单列待确认。':'名称严格逐字核对；改写列为不一致。'}强制同步库存业务要求尚未确认。`;
  selected=report.results.find(r=>r.status!=='一致'&&!r.supplemental)?.id??report.results.find(r=>r.status!=='一致')?.id??report.results[0]?.id;page=0;issuePage=0;$('export').disabled=!report.results.length;render();
}
function invalidate(){handling.reset();report=null;selected=null;$('export').disabled=true;$('summary').className='card summary wait';$('summary-title').textContent='文件或规则已变化，请重新复核';$('summary-text').textContent='旧结论已清除，结果会按本次选择重新计算。';$('summary-meta').textContent='未修改任何 Excel 文件';render();}
async function save(){
  const payload={report,logs,names,isCurrent,date:new Date().toISOString(),issueHandling:handling.records,diskManifest:diskTask?.manifest};if(diskTask)await diskTask.finish(payload);if(JSON.stringify(payload).length>6_000_000){log('结果超过本机历史保存限制，请导出结果。');return;}
  try{if(globalThis.chrome?.storage?.local)await chrome.storage.local.set({['task'+task]:payload});else localStorage.setItem('review-task'+task,JSON.stringify(payload));}catch{log('未保存本机历史，请导出结果。');}
}
async function calculate(useBatch=false){
  if(platformTask()){
    if(busy)return;busy=true;
    try{
      const context=await collectorContext('rapido');if(context.operation!=='listing_before')throw Error('任务类型不一致');
      const response=await submitCapture(context,{collection_complete:true,files:{processed:$('brand-file').files[0]}});
      report=response.result;display();status('中台复核完成，原任务已保存。');
    }catch(error){status(error.message,true);}finally{busy=false;}
    return;
  }
  if(useBatch)return status('正式版请上传本批文件；不载入开发快照。',true);
  if(busy)return;
  if(!useBatch&&task===2&&$('rules-mode').value==='upload'&&!$('rules-file').files[0])return status('请选择规则表，或明确选择使用已内置规则。',true);
  if(!useBatch&&!isCurrent&&!$('brand-file').files[0]&&!generatedInput)return status('请选择品牌来源文件，或使用生成结果复核。',true);
  if(!useBatch&&task===3&&!isCurrent&&!$('target-file').files[0])return status('请选择填好的上架模板。',true);
  busy=true;document.querySelectorAll('nav button:not([disabled]),input:not([disabled]),select:not([disabled]),#run-task,#load-current,#task-history,#generate-products:not([disabled]),#use-generated:not([disabled]),#export-generated:not([disabled])').forEach(e=>{e.dataset.wasEnabled='1';e.disabled=true;});
  try{
    logs=[];diskTask=null;invalidate();
    if(isExtension())diskTask=await DiskTask.create('pre',useBatch?{}:{brand:$('brand-file').files[0],original:$('target-file').files[0],rules:$('rules-mode').value==='upload'?$('rules-file').files[0]:null},{sizeMode:$('size-mode').value,source:useBatch?'明确载入文件快照':'本批选择'},useBatch?batch:generatedInput?{generated:generated.sheets}:null);
    let brand,processed,upload,original,selectedRules={records:batch.rules,name:batch.rulesName,origin:'已内置规则',sha256:null};
    if(useBatch){generatedInput=false;if(task===2){$('rules-file').value='';$('rules-mode').value='upload';}isCurrent=true;$('brand-file').value='';$('target-file').value='';brand=batch.brand;upload=batch.upload;processed=brand;original=brand;names={brand:batch.brandName,original:batch.brandName,target:task===2?batch.brandName:batch.uploadName};log('载入用户提供的本次真实文件快照，非演示数据。');}
    else{
      const first=$('brand-file').files[0],second=$('target-file').files[0];
      if(generatedInput&&generated){brand=generated.sheets;names.brand='自动生成商品信息（'+generated.sourceName+'）';}
      else if(first){status('正在读取来源表…');brand=await readExcel(first,{preserveErrors:task===2});names.brand=first.name;}else brand=batch.brand;
      if(task===2){processed=brand;original=second?await readExcel(second,{preserveErrors:true}):brand;names.target=names.brand;names.original=second?.name||names.brand;}
      else{upload=second?await readExcel(second):batch.upload;names.target=second?.name||batch.uploadName;}
      isCurrent=!first&&!second;
    }
    if(task===2&&!useBatch&&$('rules-mode').value==='upload'){status('正在读取上传的规则表…');selectedRules=await readRuleFile($('rules-file').files[0]);}
    if(task===2){names.rules=selectedRules.name;names.rulesOrigin=selectedRules.origin;names.rulesHash=selectedRules.sha256;showRules(selectedRules.records,selectedRules.name,selectedRules.origin);}
    status('正在逐 SKU 复核…');await new Promise(resolve=>setTimeout(resolve,20));
    report=task===2?reviewPreparation({brand:original,processed,ruleSheets:selectedRules.records,sizeMode:$('size-mode').value}):reviewTransfer({brand,upload,allowTitle:$('allow-title').checked});
    if(task===2)report.ruleFile={name:selectedRules.name,origin:selectedRules.origin,sha256:selectedRules.sha256,sheets:selectedRules.records.length};
    log(`来源：${names.brand}；待核对：${names.target}。`);log(task===2?`规则来源：${selectedRules.origin} / ${selectedRules.name}；已读取 ${selectedRules.records.length} 张表；SHA256：${selectedRules.sha256||'内置快照'}；尺码体系：${$('size-mode').value}。`:`名称优化：${$('allow-title').checked?'允许，差异待确认':'严格逐字一致'}。`);
    log(`完成 ${report.mainCount} 项字段检查和 ${report.supplemental} 项补充字段检查；${JSON.stringify(report.counts)}。`);
    $('batch-note').textContent=task===2?'人工映射表：'+names.target+'；对照规则：'+selectedRules.origin+' / '+selectedRules.name:(isCurrent?'本次文件已载入：':'当前选择：')+names.brand+' → '+names.target;await save();display();status(diskTask?'复核完成，记录已保存：'+diskTask.directory.displayPath:'网页预览复核完成；未连接本机日志组件。');
  }catch(e){if(diskTask)await diskTask.fail(e).catch(()=>{});report=null;render();status(e.message,true);log('复核失败：'+e.message);$('summary-title').textContent='复核未完成';$('summary-text').textContent=e.message;$('summary').className='card summary bad';}
  finally{busy=false;document.querySelectorAll('[data-was-enabled]').forEach(e=>{e.disabled=false;delete e.dataset.wasEnabled;});if(task===2)$('rules-file').disabled=$('rules-mode').value==='builtin';}
}
$('run-task').onclick=()=>calculate(false);$('load-current').onclick=()=>calculate(true);$('load-current').hidden=true;$('load-current').disabled=true;
function clearGeneration(){
  const wasUsed=generatedInput;generated=null;generatedInput=false;generationPage=0;
  $('generation-preview').hidden=true;$('use-generated').disabled=true;$('export-generated').disabled=true;
  $('generation-status').textContent='输入或规则已变化，请重新生成。';
  if(wasUsed){isCurrent=false;invalidate();}
}
function renderGeneration(){
  const rows=generated.sheets[0].rows.slice(1),pages=Math.ceil(rows.length/40);
  $('generation-head').replaceChildren(node('tr'));$('generation-head').firstChild.append(...[...generatedHeaders,'生成状态'].map(h=>node('th',h)));
  $('generation-rows').replaceChildren();
  for(const row of rows.slice(generationPage*40,(generationPage+1)*40)){
    const tr=node('tr'),waiting=generated.issues.some(i=>i.sku===row[0]);
    tr.append(...[...row,waiting?'待确认':'已生成'].map(v=>node('td',v)));$('generation-rows').append(tr);
  }
  $('generation-page').textContent=`${generationPage+1} / ${pages} · 共 ${rows.length} 行`;
  $('generation-prev').disabled=generationPage===0;$('generation-next').disabled=generationPage>=pages-1;
  const detail=node('details');detail.append(node('summary',`待确认 ${generated.issues.length} 项（导出包含完整明细）`));
  for(const issue of generated.issues.slice(0,80))line(detail,`${issue.sheet} 第 ${issue.row} 行 / ${issue.sku||'空编码'} / ${issue.field}：${issue.reason}`);
  if(generated.issues.length>80)line(detail,'页面展示前 80 项，完整明细可导出查看。');
  $('generation-issues').replaceChildren(detail);$('generation-preview').hidden=false;
}
if(task===2){
  $('generation-file').onchange=clearGeneration;
  for(const id of ['rules-file','rules-mode','size-mode'])$(id).addEventListener('change',clearGeneration);
  $('brand-file').addEventListener('change',()=>{generatedInput=false;});
  $('generation-prev').onclick=()=>{generationPage--;renderGeneration();};
  $('generation-next').onclick=()=>{generationPage++;renderGeneration();};
  $('generate-products').onclick=async()=>{
    if(busy)return;const input=$('generation-file').files[0];
    if(!input){$('generation-status').textContent='请选择包含商品编码、标题、吊牌价的 Excel。';return;}
    if($('rules-mode').value==='upload'&&!$('rules-file').files[0]){$('generation-status').textContent='请选择规则表，或明确选择使用已内置规则。';return;}
    clearGeneration();busy=true;diskTask=null;
    const enabled=[...document.querySelectorAll('input:not([disabled]),select:not([disabled]),button:not([disabled])')];enabled.forEach(e=>e.disabled=true);
    try{
      if(isExtension())diskTask=await DiskTask.create('generate',{brand:input,rules:$('rules-mode').value==='upload'?$('rules-file').files[0]:null},{sizeMode:$('size-mode').value});
      $('generation-status').textContent='正在读取输入与规则，生成商品信息…';
      const rules=$('rules-mode').value==='upload'?await readRuleFile($('rules-file').files[0]):{records:batch.rules,name:batch.rulesName,origin:'已内置规则'};
      generated=generateProducts({sheets:await readExcel(input,{preserveErrors:true}),ruleSheets:rules.records,sizeMode:$('size-mode').value});
      generated.sourceName=input.name;generated.ruleFile={name:rules.name,origin:rules.origin,sha256:rules.sha256};
      showRules(rules.records,rules.name,rules.origin);renderGeneration();

      log(`自动生成：${input.name}；依据 ${rules.origin} / ${rules.name}；尺码体系 ${generated.sizeMode}；${generated.count} 行，${generated.issues.length} 项待确认。`);
      if(diskTask)await diskTask.finish({generated,logs,names:{brand:input.name},date:new Date().toISOString()});
      $('generation-status').textContent=`已生成 ${generated.count} 行，${generated.issues.length} 项待确认。`+(diskTask?'记录已保存：'+diskTask.directory.displayPath:'网页预览未保存到磁盘。');
    }catch(e){if(diskTask)await diskTask.fail(e).catch(()=>{});clearGeneration();$('generation-status').textContent='生成失败：'+e.message;log('生成失败：'+e.message);}
    finally{busy=false;enabled.forEach(e=>e.disabled=false);$('use-generated').disabled=!generated;$('export-generated').disabled=!generated;if(generated)renderGeneration();}
  };
  $('use-generated').onclick=()=>{if(!generated||busy)return;generatedInput=true;isCurrent=false;$('brand-file').value='';invalidate();$('batch-note').textContent='本次复核来源：自动生成商品信息 / '+generated.sourceName;calculate(false);};
  $('export-generated').onclick=async()=>{
    if(!generated||busy)return;const button=$('export-generated');button.disabled=true;
    try{
      const xlsx=await xlsLibrary(),book=xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(book,xlsx.utils.aoa_to_sheet(generated.sheets[0].rows),'生成商品信息');
      const notes=[['来源文件','来源工作表','来源行','商品编码','待确认字段','依据'],...generated.issues.map(i=>[generated.sourceName,i.sheet,i.row,i.sku,i.field,i.reason])];
      xlsx.utils.book_append_sheet(book,xlsx.utils.aoa_to_sheet(notes),'待确认明细');
      xlsx.utils.book_append_sheet(book,xlsx.utils.aoa_to_sheet([['输入文件',generated.sourceName],['规则来源',generated.ruleFile.origin],['规则文件',generated.ruleFile.name],['规则 SHA256',generated.ruleFile.sha256||'内置快照'],['尺码体系',generated.sizeMode]]),'生成依据');
      download('自动生成商品信息.xlsx',xlsx.write(book,{type:'array',bookType:'xlsx'}),'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      log('已请求浏览器下载生成表，包含待确认明细与规则依据。');
    }catch(e){$('generation-status').textContent='导出失败：'+e.message;}finally{button.disabled=!generated;}
  };
}
for(const id of ['rules-file','rules-mode','brand-file','target-file','size-mode','allow-title'])$(id)?.addEventListener('change',()=>{if(id==='rules-file'){$('rules-mode').value='upload';$('rules-origin').textContent='待验证规则文件：'+($('rules-file').files[0]?.name||'未选择');$('rule-entries').replaceChildren();}if(id==='rules-mode')$('rules-file').disabled=$('rules-mode').value==='builtin';if(id.endsWith('-file')){isCurrent=false;$('batch-note').textContent='已选择新文件，请点击开始复核。';}invalidate();status('文件或规则变化，请重新复核。');});
for(const id of ['filter','search'])$(id).addEventListener(id==='search'?'input':'change',()=>{page=0;render();});$('prev').onclick=()=>{page--;render();};$('next').onclick=()=>{page++;render();};
function download(name,body,type){const url=URL.createObjectURL(new Blob([body],{type})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),20000);}
const csv=v=>{let t=String(v??'');if(/^[\s]*[=+\-@]/.test(t))t="'"+t;return '"'+t.replace(/"/g,'""')+'"';};
$('export').onclick=()=>{if(!report)return;const header=['任务','检查类型','货号','SKU','字段','依据值','实际值','结果','来源文件','来源位置','待核对文件','待核对位置','判断依据','人工处理','处理时间'];const rows=report.results.map(r=>[task,r.supplemental?'补充字段':'字段核对',r.key,r.sku,r.field,r.expected,r.actual,r.status,sourceName(r),where(r.source),names.target,where(r.target),r.reason,handling.get(r)?'已处理／特殊要求':'',handling.get(r)?.time||'']);download(`复核任务${task}-结果.csv`,'\uFEFF'+[header,...rows].map(row=>row.map(csv).join(',')).join('\r\n'),'text/csv;charset=utf-8');log('已导出全部 '+rows.length+' 条结果，不受筛选影响。');};
$('export-log').onclick=()=>download(`复核任务${task}-执行日志.json`,JSON.stringify({task,files:names,logs},null,2),'application/json');
$('task-history').onclick=async(event)=>{if(busy)return status('正在保存或执行复核，请稍后再载入历史。',true);try{const payload=event?.detail?.payload||(globalThis.chrome?.storage?.local?(await chrome.storage.local.get('task'+task))['task'+task]:JSON.parse(localStorage.getItem('review-task'+task)||'null'));if(!payload)return status('暂无上次结果。');if(task===2&&(payload.report.ruleVersion!==MAPPED_RULE_VERSION||!payload.report.ruleFile))return status('上次结果使用旧规则，请重新复核。',true);({report,logs,names,isCurrent}=payload);diskTask=payload.diskManifest?DiskTask.from(payload.diskManifest):null;handling.reset(payload.issueHandling);if(task===2)$('rules-origin').textContent=`历史结果依据：${report.ruleFile.origin} / ${report.ruleFile.name}，${report.ruleFile.sheets} 张表；重新复核将使用当前选定文件。`;$('logs').textContent=logs.map(x=>`[${x.time}] ${x.message}`).join('\n');$('batch-note').textContent='历史来源：'+names.brand+' → '+names.target;display();status('正在查看已保存的历史结果：'+new Date(payload.date).toLocaleString('zh-CN'));}catch{status('无法读取本机历史。',true);}};
$('batch-note').textContent='请选择本批复核文件；此前文件快照仅在点击载入后使用。';status('请选择文件后开始复核。');
