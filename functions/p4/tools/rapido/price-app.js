import {readExcel} from './excel.js';
import {priceTables,reviewPrices,reviewTimes} from './price-review.js';
import {DiskTask,isExtension,diskHistory,readDiskResult,openDiskFolder,initNativePanel} from './native-records.js';
import {platformTask,collectorContext,submitCapture} from './brand-capture.js';
const el=id=>document.getElementById(id);
let report=null,names={},page=0,generation=0,busy=false;
const logs=[];
function log(message){logs.push(new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+' '+message);el('logs').textContent=logs.join('\n');}
function reset(){generation++;report=null;el('results').hidden=true;el('export').disabled=true;el('status').textContent='文件已变更，请重新复核。';}
for(const id of ['price','backend','time'])el(id).onchange=reset;
function render(){
  if(!report)return;
  el('results').hidden=false;el('export').disabled=false;
  const s=report.summary;el('summary').textContent=`${s.spus} 个款号 · ${s.skus} 行 SKU · ${s.consistent} 项一致 · ${s.issues} 项需核查`;
  el('scope').textContent=s.sourceOnly?`仅核查本次后台导出范围；价格表另有 ${s.sourceOnly} 个款号未参与。`:'';
  const q=el('search').value.trim().toLowerCase(),filter=el('filter').value;
  const rows=report.results.filter(r=>(filter==='all'||(filter==='issues'?r.status!=='一致':r.status==='一致'))&&Object.values(r).join(' ').toLowerCase().includes(q));
  const pages=Math.max(1,Math.ceil(rows.length/100));page=Math.min(page,pages-1);el('rows').replaceChildren();
  for(const r of rows.slice(page*100,page*100+100)){const tr=document.createElement('tr');for(const v of [r.status,[r.key,r.sku].filter(Boolean).join(' / '),r.field,r.actual,r.expected,r.target,r.source,r.reason]){const td=document.createElement('td');td.textContent=String(v);tr.append(td);}el('rows').append(tr);}
  if(!rows.length){const tr=document.createElement('tr'),td=document.createElement('td');td.colSpan=8;td.textContent='当前筛选无明细。';tr.append(td);el('rows').append(tr);}
  el('page').textContent=`${page+1} / ${pages} · ${rows.length} 项`;el('prev').disabled=page===0;el('next').disabled=page===pages-1;
}
el('run').onclick=async()=>{
  if(busy)return;
  if(platformTask()){
    busy=true;el('run').disabled=true;
    try{
      const context=await collectorContext('rapido');if(context.operation!=='price')throw Error('任务类型不一致');
      const task=await submitCapture(context,{collection_complete:true,files:{backend:el('backend').files[0]}});
      report=task.result;page=0;render();el('status').textContent='中台复核完成，原任务已保存。';
    }catch(error){el('status').textContent=error.message;}finally{busy=false;el('run').disabled=false;}
    return;
  }
  const price=el('price').files[0],backend=el('backend').files[0],time=el('time').files[0];if(!backend||(!price&&!time)){el('status').textContent='请选择后台表，并至少选择价格表或时间表。';return;}
  reset();const current=generation;busy=true;el('run').disabled=true;for(const id of ['price','backend','time'])el(id).disabled=true;
  let task;
  try{
    names={price:price?.name||'',backend:backend.name,time:time?.name||''};el('status').textContent='正在读取并复核…';log('开始：'+Object.values(names).filter(Boolean).join('；'));
    if(isExtension())task=await DiskTask.create('price',{price,backend,original:time},{mapping:'SPU／商品货号 → 款号；吊牌价 → 吊牌价；页面价 → 售价；开始／结束时间 → 促销开始／结束时间（精确到分钟）'});
    if(task)await task.confirmP4();
    const [a,b,c]=await Promise.all([price?readExcel(price,{preserveErrors:true}):null,readExcel(backend,{preserveErrors:true}),time?readExcel(time,{preserveErrors:true}):null]);
    if(task)await task.confirmP4();
    const priceOutput=a?reviewPrices(priceTables(a,'price'),priceTables(b,'backend')):null;
    const timeOutput=c?reviewTimes(priceTables(c,'time'),priceTables(b,'backendTime')):null;
    const output=priceOutput||timeOutput;
    if(priceOutput&&timeOutput){output.results.push(...timeOutput.results);output.summary.consistent+=timeOutput.summary.consistent;output.summary.issues+=timeOutput.summary.issues;}
    if(task){await task.event('调价复核',{names,summary:output.summary});await task.finish({date:new Date().toISOString(),names,report:output});}
    if(current!==generation)return;report=output;page=0;render();log(`完成：${output.summary.issues} 项需核查`);el('status').textContent=isExtension()?'复核完成，结果和原始文件已保存。':'预览复核完成；日志与历史需在扩展中使用。';
  }catch(error){report=null;el('results').hidden=true;el('export').disabled=true;el('status').textContent='复核失败：'+error.message;log('失败：'+error.message);if(task)await task.fail(error).catch(()=>{});}
  finally{busy=false;el('run').disabled=false;for(const id of ['price','backend','time'])el(id).disabled=false;}
};
for(const id of ['filter','search'])el(id).oninput=()=>{page=0;render();};el('prev').onclick=()=>{page--;render();};el('next').onclick=()=>{page++;render();};
el('export').onclick=()=>{
  if(!report)return;
  const quote=v=>'"'+String(v??'').replace(/^[=+@\-]/,"' $&").replaceAll('"','""')+'"';
  const rows=[['状态','款号','SKU','字段','实际值','应为值','后台单元格','依据单元格','原因','后台文件','依据文件'],...report.results.map(r=>[r.status,r.key,r.sku,r.field,r.actual,r.expected,r.target,r.source,r.reason,names.backend,r.basis==='time'?names.time:names.price])];
  const url=URL.createObjectURL(new Blob(['\ufeff'+rows.map(r=>r.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'})),a=document.createElement('a');a.href=url;a.download='RAPIDO调价复核.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
el('show-logs').onclick=()=>el('logs-dialog').showModal();
el('show-history').onclick=async()=>{
  const box=el('history');box.textContent='正在读取…';el('history-dialog').showModal();
  try{if(!isExtension()){box.textContent='网页预览：历史记录需在扩展中查看。';return;}const entries=await diskHistory('price');box.textContent=entries.length?'':'暂无调价复核历史。';for(const entry of entries){const row=document.createElement('p');row.textContent=`${entry.started_at||entry.task_id} · ${entry.state} `;const view=document.createElement('button');view.textContent='查看结果';view.disabled=entry.state!=='已完成';view.onclick=async()=>{try{const saved=await readDiskResult(entry);names=saved.names;report=saved.report;page=0;render();el('status').textContent='正在查看历史结果；重新复核请使用当前上传文件。';el('history-dialog').close();}catch(e){el('status').textContent=e.message;}};const open=document.createElement('button');open.textContent='打开任务目录';open.onclick=()=>openDiskFolder(entry).catch(e=>el('status').textContent=e.message);row.append(view,open);box.append(row);}}catch(e){box.textContent=e.message;}
};
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>el(b.dataset.close).close();
log('等待上传。价格采用表头识别；数值比较，空值不补零。');
initNativePanel();
