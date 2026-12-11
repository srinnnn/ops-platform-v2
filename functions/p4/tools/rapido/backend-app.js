import {platformTask,collectorContext,submitCapture} from './brand-capture.js';
import {createIssueHandling,handlingCounts} from './issue-handling.js';
import {DiskTask,isExtension} from './native-records.js?v=issue-handling-20261026';
import {RESULT_HEADERS,matchesResult,appendResultCells} from './result-view.js?v=issue-handling-20261026';
import {readExcel} from './excel.js';
import {reviewBackend,BACKEND_VERSION} from './backend-core.js?v=golf-title-20261023';
const $=id=>document.getElementById(id),el=(tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;};
const labels={backend:'后台商品导出表',listing:'上架清单',commission:'分销比例',follow:'跟随规则',price:'调价清单'},roles={'上架清单':'listing','分销比例':'commission','跟随规则':'follow','调价清单':'price'};
let report=null,names={},logs=[],page=0,ipage=0,selected=null,busy=false,diskTask=null;
document.title='上架后导出复核 · RAPIDO 品牌复核工作台';
document.querySelector('h1').textContent='上架后导出复核';
document.querySelector('.eyebrow').textContent='新品上架 / 复核任务 02';
document.querySelector('.intro p').textContent='以上架清单、分销比例、跟随规则和调价清单为依据，核对后台商品导出表。';
document.querySelector('.version').textContent='v1.3.1';
const card=document.querySelector('.work-main > .card');card.replaceChildren(el('h2','01 选择本批复核文件'));
const grid=el('div');grid.className='file-grid';
for(const [id,label] of Object.entries(labels)){const box=el('div');box.className='field';const l=el('label',label+(id==='backend'?'（必选）':''));l.htmlFor=id;const i=el('input');i.type='file';i.id=id;i.accept='.xlsx';box.append(l,i);grid.append(box);}card.append(grid,el('p','后台表必选，其余四份至少选择一份。只复核依据表涉及的商品；后台其他商品不判错。'));
const details=el('details'),rules=el('div');rules.className='rules-body';details.append(el('summary','查看复核规则与字段对应'),rules);card.append(details);
for(const t of ['分销比例与跟随规则已合并到本模块，保留原规则。按货号核对全部 SKU；分销空白默认 0.050 / 0 / 0 / 0 / 0；跟随空白跳过。','上架清单按 SKU 唯一匹配，只核对已填写字段。分类 ID 按模板表头的 ID 与名称对应；缺列或含义不明确列待确认。名称按填写内容比较；高尔夫系列允许将 GOLF 移到 RAPIDO 后面，其余文字继续核对。','调价清单：仅检查清单所列货号的全部 SKU。销售价 → 后台吊牌价，促销价/换购价 → 后台促销价（导出列为“售价”时使用该列）；两项分别按调价表核对，允许价格不同。开始时间、结束时间 → 促销开始时间、促销结束时间，精确到分钟。本次上架清单中未列入调价表的商品，促销价按上架清单吊牌价核对；不检查其促销时间。未上传调价表时，上架清单内商品均按该默认价格核对。','货号和 SKU 区分大小写并保留前导零；只去除匹配编码首尾空白。重复、缺失和无法判断的字段显式报告。'])rules.append(el('p',t));
const mappingGrid=el('div');mappingGrid.className='mapping-grid';
for(const [id,label,options] of [['map-one','跟随值 1',['跟随规则','允许','可使用']],['map-zero','跟随值 0',['','不允许','不可用','不使用']]]){const l=el('label',label),s=el('select');s.id=id;for(const value of options){const o=el('option',value||'未确认 · 列待确认');o.value=value;s.append(o);}l.append(s);mappingGrid.append(l);}rules.append(mappingGrid);
const confirm=el('label');confirm.className='confirmation';const c=el('input');c.type='checkbox';c.id='confirm';confirm.append(c,el('span','已确认使用本批实际数据，并核实以上字段对应和跟随规则。'));card.append(confirm);
const actions=el('div');actions.className='run-line';for(const [id,label] of [['run-backend','开始复核'],['backend-history','上次结果']]){const b=el('button',label);b.id=id;if(id==='run-backend')b.className='primary';actions.append(b);}const status=el('span','请选择文件后开始复核');status.id='status';status.setAttribute('role','status');status.setAttribute('aria-live','polite');actions.append(status);card.append(actions);
document.querySelector('.results thead tr').replaceChildren(...RESULT_HEADERS.map(t=>el('th',t)));
document.querySelector('footer').textContent='复核任务 02 · 本机解析 · 不修改原 Excel · v1.3.1';
const where=p=>p?`${p.sheet} / ${p.cell||'第 '+p.row+' 行'}`:'未匹配';
const fmt=v=>v==null||v===''?'—':String(v);
function log(t){if(diskTask)void diskTask.event('执行日志',{message:t}).catch(error=>{const label=$('native-log-status');if(label)label.textContent='本次日志未保存：'+error.message;});logs.push(t);$('logs').textContent=logs.join('\n');}
const handling=createIssueHandling({notify:(text,error=false)=>{status.textContent=text;status.className=error?'error':'';},onChange:render,persist:async(next,change)=>{
 if(busy)throw new Error('请等待当前任务完成。');if(!report)throw new Error('本批结果已变化，请重新复核。');
 const currentReport=report,currentTask=diskTask;if(isExtension()&&!currentTask)throw new Error('请先完成本批复核，或从磁盘历史载入任务后再标记。');busy=true;
 try{
  const nextLogs=[...logs,`人工处理：${change.key} / ${change.field} · ${change.handled?'已处理或特殊要求，不再提醒':'取消处理，恢复提醒'}`],payload={report:currentReport,names:{...names},logs:nextLogs,date:new Date().toISOString(),issueHandling:next,diskManifest:currentTask?.manifest};
  if(currentTask)await currentTask.saveHandling(payload,change);
  let cacheWarning=false;try{if(globalThis.chrome?.storage?.local)await chrome.storage.local.set({backendReview:payload});else localStorage.setItem('backendReview',JSON.stringify(payload));}catch(error){if(!currentTask)throw error;cacheWarning=true;}
  if(report===currentReport){logs=nextLogs;$('logs').textContent=logs.join('\n');}return {cacheWarning};
 }finally{busy=false;}
}});
function render(){
 const q=$('search').value.trim().toLowerCase(),filter=$('filter').value,all=report?.results||[],rows=all.filter(r=>matchesResult(r,filter,q)&&handling.visible(r));
 const pages=Math.max(1,Math.ceil(rows.length/80));page=Math.max(0,Math.min(page,pages-1));
 $('result-rows').replaceChildren(...rows.slice(page*80,page*80+80).map(r=>{const tr=el('tr');appendResultCells(tr,r,{sourceName:names[roles[r.kind]],targetName:names.backend,handling});return tr;}));
 handling.updateSummary(report);const handled=handlingCounts(all,handling.records);
 $('empty').hidden=rows.length>0;$('empty').textContent=report?'当前类别没有待处理结果；勾选“显示已处理项”可查看已确认的问题':'尚无复核结果';$('result-count').textContent=`${rows.length} 条 / 共 ${all.length} 条 · 待处理 ${handled.pending} · 已处理 ${handled.handled}`;$('page').textContent=`${page+1} / ${pages}`;$('prev').disabled=page===0;$('next').disabled=page===pages-1;
}
function display(){const c=report.counts,bad=c['不一致']+c['冲突']+c['缺失'],pending=c['待确认']+report.notices.length;$('summary').className='card summary '+(bad?'bad':pending||!report.results.length?'wait':'good');$('summary-title').textContent=bad?'发现异常，请查看差异':pending?'存在待确认项':report.results.length?'已检查字段全部一致':'没有可核对的字段';$('summary-text').textContent=`依据表 ${report.sourceCount} 个货号 | 匹配 ${report.matchedCount} 条 SKU | `+Object.entries(c).map(([k,v])=>`${k} ${v}`).join(' | ');$('summary-meta').textContent=`后台 ${report.backendRows} 行，范围外 ${report.outsideCount} 行不参与复核。`+(report.notices.length?'提示：'+report.notices.join('；'):'上架空白字段跳过；调价商品分别核对两项价格；本次上架清单中的未调价商品，促销价按清单吊牌价核对。');selected=report.results.find(r=>r.status!=='一致')?.id||report.results[0]?.id;page=ipage=0;$('export').disabled=!report.results.length;render();}
function invalidate(){handling.reset();report=null;selected=null;$('export').disabled=true;$('summary').className='card summary';$('summary-title').textContent='请选择本批文件并开始复核';$('summary-text').textContent='文件或规则变更后旧结果已清除。';$('summary-meta').textContent='不修改原始 Excel';render();}
async function store(){const value={report,names,logs,date:new Date().toISOString(),issueHandling:handling.records,diskManifest:diskTask?.manifest};if(diskTask)await diskTask.finish(value);try{if(JSON.stringify(value).length>6000000){log('结果过大，请导出 CSV；未保存历史。');return;}if(globalThis.chrome?.storage?.local)await chrome.storage.local.set({backendReview:value});else localStorage.setItem('backendReview',JSON.stringify(value));}catch{log('无法保存历史，请导出结果。');}}
for(const id of [...Object.keys(labels),'map-one','map-zero','confirm'])$(id).onchange=()=>{if(id!=='confirm')$('confirm').checked=false;invalidate();status.textContent='文件或规则已变化，请重新复核。';};
$('run-backend').onclick=async()=>{
 if(platformTask()){
  if(busy)return;busy=true;
  try{
   if(!$('confirm').checked)throw Error('请先确认本批数据及字段对应。');
   const context=await collectorContext('rapido');if(context.operation!=='listing_after')throw Error('任务类型不一致');
   const task=await submitCapture(context,{collection_complete:true,files:{backend:$('backend').files[0]}});
   report=task.result;display();status.textContent='中台复核完成，原任务已保存。';
  }catch(error){status.textContent=error.message;}finally{busy=false;}
  return;
 }
 if(busy)return;status.className='';if(!$('backend').files[0]){status.textContent='请选择后台商品导出表。';return;}if(!Object.keys(labels).some(k=>k!=='backend'&&$(k).files[0])){status.textContent='请至少提供一份复核依据表。';return;}if(!$('confirm').checked){status.textContent='请先确认本批数据及字段对应。';return;}
 busy=true;invalidate();logs=[];names={};diskTask=null;const controls=[...card.querySelectorAll('input,select,button')];controls.forEach(n=>n.disabled=true);
 try{if(isExtension())diskTask=await DiskTask.create('post',Object.fromEntries(Object.keys(labels).map(id=>[id,$(id).files[0]])),{mapping:{'1':$('map-one').value,'0':$('map-zero').value}});const data={mapping:{'1':$('map-one').value}};if($('map-zero').value)data.mapping['0']=$('map-zero').value;for(const id of Object.keys(labels)){const f=$(id).files[0];if(!f)continue;status.textContent='正在读取 '+f.name;names[id]=f.name;data[id]=await readExcel(f);log(`${labels[id]}：${f.name}`);}if(diskTask)await diskTask.confirmP4();report=reviewBackend(data);log('规则：上架空白跳过；仅对调价清单所列货号的全部 SKU 核对销售价→吊牌价、促销价/换购价→促销价（导出表可名为售价）及促销起止时间；吊牌价与促销价分别核对，允许不同；上架清单中的未调价商品按清单吊牌价核对促销价；其余商品跳过价格复核；时间按分钟。');log('跟随映射：'+JSON.stringify(data.mapping));log('完成：'+JSON.stringify(report.counts));for(const n of report.notices)log(n);await store();display();status.textContent=diskTask?'复核完成，记录已保存：'+diskTask.directory.displayPath:'网页预览复核完成；未连接本机日志组件。';}catch(e){if(diskTask)await diskTask.fail(e).catch(()=>{});invalidate();status.className='error';status.textContent=e.message;log('复核失败：'+e.message);$('summary-title').textContent='复核未完成';$('summary-text').textContent=e.message;}finally{busy=false;controls.forEach(n=>n.disabled=false);}
};
for(const id of ['search','filter'])$(id).addEventListener(id==='search'?'input':'change',()=>{page=ipage=0;render();});$('prev').onclick=()=>{page--;render();};$('next').onclick=()=>{page++;render();};
function download(name,body,type){const url=URL.createObjectURL(new Blob([body],{type})),a=el('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),20000);}
const csv=v=>'"'+String(v??'').replace(/^[\s]*[=+\-@]/,m=>"'"+m).replace(/"/g,'""')+'"';
$('export').onclick=()=>{if(!report)return;const rows=[['模块','货号','SKU','字段','依据原值','应为','后台值','结果','依据文件','依据位置','后台文件','后台位置','处理依据','人工处理','处理时间'],...report.results.map(r=>[r.kind,r.key,r.sku,r.field,r.brandValue,r.expected,r.actual,r.status,names[roles[r.kind]],where(r.source),names.backend,where(r.target),r.reason,handling.get(r)?'已处理／特殊要求':'',handling.get(r)?.time||''])];download('上架后导出复核.csv','\uFEFF'+rows.map(r=>r.map(csv).join(',')).join('\r\n'),'text/csv;charset=utf-8');};
$('export-log').onclick=()=>download('上架后导出复核日志.json',JSON.stringify({version:BACKEND_VERSION,names,logs},null,2),'application/json');
$('backend-history').onclick=async(event)=>{if(busy){status.textContent='正在保存或执行复核，请稍后再载入历史。';return;}try{const value=event?.detail?.payload||(globalThis.chrome?.storage?.local?(await chrome.storage.local.get('backendReview')).backendReview:JSON.parse(localStorage.getItem('backendReview')||'null'));if(!value){status.textContent='暂无历史结果。';return;}if(value.report.version!==BACKEND_VERSION){status.textContent='历史规则已变化，请重新复核。';return;}({report,names,logs}=value);diskTask=value.diskManifest?DiskTask.from(value.diskManifest):null;handling.reset(value.issueHandling);$('logs').textContent=logs.join('\n');display();status.textContent='历史结果：'+new Date(value.date).toLocaleString('zh-CN');}catch{status.textContent='无法读取历史结果。';}};
invalidate();
