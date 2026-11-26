import {DEFAULT_RANGES,PDP_ROOT,fullMaterialPath,mergeRecords,scanMaterials} from './materials-core.js';
import {callEngine} from './engine-client.js';

const DB='brand-review-materials', STORE='index';
let dbPromise;
function database() {
  return dbPromise ||= new Promise((resolve,reject)=>{
    const request=indexedDB.open(DB,1);
    request.onupgradeneeded=()=>request.result.createObjectStore(STORE);
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
async function readState() {
  const db=await database();
  return new Promise((resolve,reject)=>{
    const request=db.transaction(STORE).objectStore(STORE).get('current');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
async function saveState(state) {
  const db=await database();
  await new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,'readwrite');tx.objectStore(STORE).put(state,'current');
    tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('保存失败'));
  });
}
const exclusive=fn=>navigator.locks.request('brand-review-material-index',fn);

export function initMaterials(onBusy) {
  const $=id=>document.getElementById(id);
  let state, page=0, controller, busy=false;
  const message=(text,error=false)=>{ $('materials-status').textContent=text;$('materials-status').classList.toggle('error',error); };
  const controls=(value,scanning=true)=>{
    busy=value;onBusy(value);
    for(const control of $('materials-panel').querySelectorAll('input,select,button'))control.disabled=value;
    $('materials-stop').hidden=!value||!scanning;$('materials-stop').disabled=false;
  };
  const guard=fn=>async()=>{try{await fn();}catch(error){if(error.name!=='AbortError')message(error.message,true);else message(error.message);}};
  function render() {
    const query=$('materials-search').value.trim().toLowerCase(),category=$('materials-category').value;
    const lastScan=state?.lastScan;
    $('materials-new-only').disabled=busy||!lastScan;
    if(!lastScan)$('materials-new-only').checked=false;
    const source=$('materials-new-only').checked ? lastScan.records : (state?.records||[]);
    const rows=source.filter(row=>(!category||row.path.startsWith(category+'\\'))&&
      (!query||[row.sku,row.batch,fullMaterialPath(row.path)].some(value=>value.toLowerCase().includes(query))))
      .sort((a,b)=>a.sku.localeCompare(b.sku)||a.path.localeCompare(b.path));
    const pages=Math.max(1,Math.ceil(rows.length/100));page=Math.min(page,pages-1);
    $('materials-body').replaceChildren();
    for(const row of rows.slice(page*100,(page+1)*100)) {
      const tr=document.createElement('tr');
      for(const value of [row.sku,row.batch,fullMaterialPath(row.path)]) {const td=document.createElement('td');td.textContent=value;tr.append(td);}
      $('materials-body').append(tr);
    }
    $('materials-count').textContent=`共 ${state?.records.length||0} 条位置记录，当前筛选 ${rows.length} 条`;
    $('materials-page').textContent=`第 ${page+1} / ${pages} 页`;
    $('materials-prev').disabled=busy||page===0;$('materials-next').disabled=busy||page>=pages-1;
    $('materials-root').textContent=state?.root ? '已选择：'+state.root.name+'（PDP 总文件夹）' : '未选择目录；现有清单可以直接查询和导出。';
    $('materials-path-root').textContent='完整路径根目录：'+PDP_ROOT;
    $('materials-updated').textContent=state?.updatedAt?'上次成功扫描：'+new Date(state.updatedAt).toLocaleString('zh-CN'):'当前为导入的素材清单，尚未在这台电脑扫描。';
    $('materials-delta').replaceChildren();
    if(lastScan){
      const total=document.createElement('strong');
      total.textContent=`最近一次成功更新：更新前 ${lastScan.before} 条，本次新增 ${lastScan.added} 条，更新后 ${lastScan.after} 条`;
      if(lastScan.mode==='full')total.textContent=`最近一次全部读取：读取前 ${lastScan.before} 条，新增 ${lastScan.added} 条，移除失效 ${lastScan.removed} 条，读取后 ${lastScan.after} 条`;
      const detail=document.createElement('p');detail.className='hint';
      detail.textContent=DEFAULT_RANGES.map(({name})=>`${name}新增 ${lastScan.records.filter(row=>row.path.startsWith(name+'\\')).length} 条`).join('；')+'。按素材位置记录计数，同一货号的不同路径分别计算。';
      $('materials-delta').append(total,detail);
    }else{
      $('materials-delta').textContent=state?.updatedAt?'旧版更新未记录新增数量，下一次成功更新后开始统计。':'当前已收录 '+(state?.records.length||0)+' 条；首次成功更新后显示新增数量。';
    }
  }
  function showSettings() {
    $('materials-year').value=state.year;
    for(const [index,range] of state.ranges.entries()) {
      for(const key of ['start','end'])$('materials-'+index+'-'+key).value=range[key].replace(/^(\d{4})(\d{2})(\d{2})$/,'$1-$2-$3');
    }
  }
  const ready=exclusive(async()=>{
    const response=await fetch(chrome.runtime.getURL('materials-seed.json'));
    if(!response.ok)throw new Error('内置素材清单读取失败');
    const seed=await response.json();
    // Seed only a new profile. Never resurrect records removed by a full read.
    state=await readState()||{records:mergeRecords([],seed).records,year:'2026',ranges:DEFAULT_RANGES.map(row=>({...row}))};
    await saveState(state);showSettings();render();message('素材索引已就绪，可查询、导出或选择目录后读取。');
  });
  ready.catch(error=>message(error.message,true));

  $('materials-choose').onclick=guard(async()=>{
    await ready;
    if(!window.showDirectoryPicker)throw new Error('当前浏览器不支持选择目录，请使用新版 Edge 或 Chrome');
    // Invoke picker before any asynchronous database work, preserving user activation.
    const root=await window.showDirectoryPicker({id:'pdp-materials',mode:'read'});
    await exclusive(async()=>{state=await readState();state.root=root;await saveState(state);});
    render();message('目录已记住。请确认年份及日期范围，再选择全部读取或增量更新。');
  });
  const readMaterials=async(mode)=>{
    message('正在准备扫描…');
    await ready;
    const year=$('materials-year').value.trim();
    const ranges=DEFAULT_RANGES.map((row,index)=>({...row,
      start:$('materials-'+index+'-start').value.replaceAll('-',''),end:$('materials-'+index+'-end').value.replaceAll('-','')}));
    // Request access directly from the click. Reloading the page may require renewed permission.
    if(!state.root)throw new Error('请先选择包含“大片、人模、上架PDP”的 PDP 总文件夹');
    if(await state.root.requestPermission({mode:'read'})!=='granted')throw new Error('目录读取未获授权，请重新选择 PDP 总文件夹');
    controls(true);controller=new AbortController();
    try {
      await exclusive(async()=>{
        state=await readState();
        if(await state.root.queryPermission({mode:'read'})!=='granted')throw new Error('目录已改变，请重新选择并授权后再扫描');
        message(mode==='full'?'正在全部读取所选范围，读取完成后统一重建索引…':'正在检查目录，已有货号文件夹不会进入；只追加新路径…');
        const result=await scanMaterials(state.root,year,ranges,state.records,{
          mode,signal:controller.signal,onProgress:progress=>message(`正在检查：${progress.path}；识别 ${progress.matched} 个位置，新增 ${progress.added} 条`),
        });
        const updatedAt=new Date().toISOString();
        const lastScan={before:state.records.length,added:result.added,after:result.records.length,
          records:result.newRecords,removed:result.removed,mode};
        const next={...state,records:result.records,year,ranges,updatedAt,lastScan};
        await saveState(next);state=next;
        const empty=Object.entries(result.counts).filter(([,count])=>!count).map(([name])=>name);
        message((mode==='full'?`全部读取完成：识别 ${result.matched} 个位置，新增 ${result.added} 条，移除失效 ${result.removed} 条，共 ${state.records.length} 条。`:`更新完成：新增 ${result.added} 条，共 ${state.records.length} 条。`)+
          (empty.length?` 所选范围内未识别到货号：${empty.join('、')}，请检查目录命名或日期范围。`:''));
      });
    } finally {controller=null;controls(false);render();}
  };
  $('materials-refresh').onclick=guard(()=>readMaterials('incremental'));
  $('materials-full').onclick=guard(()=>readMaterials('full'));
  $('materials-stop').onclick=()=>{controller?.abort();message('正在停止，原有索引保留…');};
  $('materials-export').onclick=guard(async()=>{
    await ready;
    controls(true,false);message('正在生成 Excel，首次启动可能需要稍候…');
    try {
      state=await readState();
      const result=await callEngine({operation:'materials-export',records:state.records.map(row=>({...row,path:fullMaterialPath(row.path)}))});
      const bytes=Uint8Array.from(atob(result.data),char=>char.charCodeAt(0));
      const blob=new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}),url=URL.createObjectURL(blob);
      const link=document.createElement('a');link.href=url;link.download=result.filename;link.click();
      setTimeout(()=>URL.revokeObjectURL(url),10000);
      message('已导出全部索引为 Excel 文件。');
    } finally {controls(false);render();}
  });
  for(const id of ['materials-search','materials-category','materials-new-only'])$(id).addEventListener('input',()=>{page=0;render();});
  $('materials-prev').onclick=()=>{page--;render();};$('materials-next').onclick=()=>{page++;render();};
  return {ready,show:async()=>{await ready;state=await readState();render();}};
}
