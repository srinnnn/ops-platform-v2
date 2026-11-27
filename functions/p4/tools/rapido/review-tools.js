import {initNativePanel,diskHistory,readDiskResult,openDiskFolder,isExtension} from './native-records.js?v=issue-handling-20261026';
const el=id=>document.getElementById(id);
function node(tag,text){const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;}
export function initReviewTools(task){
  const backend=task==='4',title=backend?'上架后导出复核':'上架前商品信息复核',key=backend?'backendReview':'task'+task;
  initNativePanel();
  const restore=el(backend?'backend-history':'task-history');
  restore.textContent='查看结果';el('history-actions').append(restore);
  el('logs-module').textContent=title+' · 当前任务的本机执行记录';
  el('history-module').textContent=title+' · 自动保存在工具目录下的“日志”，按任务分别保存。';
  el('show-logs').onclick=()=>el('logs-dialog').showModal();
  el('show-history').onclick=async()=>{
    const list=el('history-list');list.replaceChildren(node('p','正在读取历史记录…'));restore.hidden=true;el('history-dialog').showModal();
    try{
      list.replaceChildren();
      if(isExtension()){
        try{
          const entries=await diskHistory(backend?'post':'pre');
          for(const entry of entries){
            const row=node('div');row.className='history-entry';
            row.append(node('span',`${entry.started_at||entry.task_id} · ${entry.module} · ${entry.state} · ${(entry.inputs||[]).map(file=>file.filename).join('、')}`));
            const view=node('button',entry.browser_module==='generate'?'打开生成记录':'查看结果');view.disabled=!!entry.unreadable||entry.state!=='已完成';view.onclick=async()=>{try{if(entry.browser_module==='generate'){await openDiskFolder(entry);return;}const payload=await readDiskResult(entry);restore.dispatchEvent(new CustomEvent('click',{detail:{payload:{...payload,diskManifest:entry}}}));}catch(error){row.append(node('p','无法读取结果：'+error.message));}};
            const open=node('button','打开任务文件夹');open.onclick=()=>openDiskFolder(entry).catch(error=>row.append(node('p',error.message)));row.append(view,open);list.append(row);
          }
          if(entries.length) return;
          list.append(node('p','磁盘日志中暂无本模块任务。'));
        }catch(error){list.append(node('p','无法读取本机组件日志：'+error.message));}
      }
      const saved=globalThis.chrome?.storage?.local?(await chrome.storage.local.get(key))[key]:JSON.parse(localStorage.getItem(backend?key:'review-task'+task)||'null');
      if(!saved){list.append(node('p','暂无历史记录，完成复核后会保存本模块的最近一次结果。'));return;}
      list.append(node('p','此前浏览器缓存记录（只读查看，不代表本次磁盘保存状态）'));
      list.append(node('h3',new Date(saved.date).toLocaleString('zh-CN')));
      const files=node('dl',null);
      for(const name of [...new Set(Object.values(saved.names||{}))])files.append(node('dd',name));
      list.append(files,node('p',`共 ${saved.report?.results?.length||0} 条复核结果`),node('p','点击“查看结果”载入已保存结果；当前选择的文件不会被替换。'));
      restore.hidden=false;
      if(backend)restore.disabled=el('run-backend').disabled;
    }catch{list.replaceChildren(node('p','无法读取本机历史。'));}
  };
  restore.addEventListener('click',()=>el('history-dialog').close());
  for(const button of document.querySelectorAll('[data-close]'))button.onclick=()=>el(button.dataset.close).close();
}
