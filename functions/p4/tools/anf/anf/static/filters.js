'use strict';
// Per-sheet file filters. Shared value tokens come from the workbook API; no client-side row comparison.
const sheetFilterUI=(()=>{
 const states=new Map(),cache=new Map();let pending=0,serial=0;
 const activeNames=()=>[...new Set([...selectedSheets(),...($('baseline-sheet').value?[$('baseline-sheet').value]:[])])];
 function changed(){$('filter-preview-result').textContent='条件已变更，可预览筛选数量。';controls();}
 async function valuesFor(sheet,index,config=null){
  const key=JSON.stringify([workbook.workbook_id,$('brand').value,sheet,index,config]);
  if(!cache.has(key)){
   const params=new URLSearchParams({sheet,column_index:index,brand:$('brand').value});
   const url='/api/workbooks/'+workbook.workbook_id+'/filter-values';
   const request=config?api(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sheet_name:sheet,column_index:index,brand:$('brand').value,...config})}):api(url+'?'+params);
   cache.set(key,request.catch(e=>{cache.delete(key);throw e;}));
  }
  return (await cache.get(key)).values;
 }
 function check(label,key,checked,onchange){
  const row=node('label','filter-value'),input=node('input');input.type='checkbox';input.value=key;input.checked=checked;
  input.addEventListener('change',()=>onchange(input.checked));row.append(input,node('span','',label));return row;
 }
 async function loadFlags(state){
  state.loading=true;state.error='';state.flagBox.replaceChildren(node('p','hint','读取Price Flag选项中…'));pending++;controls();
  try{
   const all=await valuesFor(state.name,state.meta.fields.flag);if(states.get(state.name)!==state)return;
   state.brandCount=all.reduce((n,v)=>n+v.count,0);
   const values=all.filter(v=>v.key.startsWith('s:')&&v.key!=='s:');
   if(!values.some(v=>v.key==='s:RL'))values.unshift({key:'s:RL',label:'RL',count:0});
   state.flagBox.replaceChildren();
   state.flagCounts=new Map(values.map(v=>[v.label,v.count]));
   for(const v of values)state.flagBox.append(check(v.label+'（'+v.count+'行）',v.label,state.flags.has(v.label),yes=>{yes?state.flags.add(v.label):state.flags.delete(v.label);refreshRules(state,0);changed();}));
   updateCount(state);
  }catch(e){state.error=e.message;state.flagBox.replaceChildren(node('p','error-item',e.message));const retry=node('button','secondary','重读筛选项');retry.type='button';retry.addEventListener('click',()=>loadFlags(state));state.flagBox.append(retry);}
  finally{state.loading=false;pending--;controls();}
 }
 function flagCount(state){return [...state.flags].reduce((n,v)=>n+(state.flagCounts?.get(v)||0),0);}
 function updateCount(state){state.count.textContent='Brand='+$('brand').value+'：'+state.brandCount+'行 → Price Flag='+[...state.flags].join('/')+'：'+flagCount(state)+'行。后续条件按顺序递进。';}
 async function refreshRules(state,start){
  const generation=++state.generation;state.refreshing=true;state.feedback.textContent='';pending++;updateCount(state);controls();
  const current=()=>states.get(state.name)===state&&state.generation===generation;
  try{
   for(let i=start;i<state.columns.length;i++){
    const rule=state.columns[i];rule.error='';rule.options=[];rule.loading=true;rule.blocked='';rule.list.replaceChildren(node('p','hint','按前置条件读取筛选值中…'));controls();
    const before=state.columns.slice(0,i);
    if(!state.flags.size||before.some(c=>!c.values.size||c.error)){
     rule.blocked='请先完成Price Flag及前面的筛选条件。';rule.loading=false;renderValues(rule);continue;
    }
    try{
     const options=await valuesFor(state.name,rule.index,{price_flags:[...state.flags],columns:before.map(c=>({column_index:c.index,values:[...c.values]}))});
     if(!current())return;
     rule.options=options;const available=new Set(options.map(v=>v.key)),removed=[...rule.values].filter(v=>!available.has(v));
     for(const value of removed)rule.values.delete(value);
     if(removed.length)state.feedback.textContent+='前置条件已变更，已清除第'+(i+1)+'个条件中'+removed.length+'个失效选择，请重新选择。';
     rule.loading=false;renderValues(rule);
    }catch(e){
     if(!current())return;rule.loading=false;rule.error=e.message;rule.list.replaceChildren(node('p','error-item',e.message));
     const retry=node('button','secondary','重试');retry.type='button';retry.addEventListener('click',()=>refreshRules(state,i));rule.list.append(retry);rule.summary.textContent='本条件读取未完成。';
    }
   }
  }finally{if(current())state.refreshing=false;pending--;controls();}
 }
 function renderValues(rule){
  const query=rule.search.value.trim().toLocaleLowerCase(),found=rule.options.filter(v=>v.label.toLocaleLowerCase().includes(query));
  rule.list.replaceChildren();
  for(const v of found.slice(0,100))rule.list.append(check(v.label+'（'+v.count+'行）',v.key,rule.values.has(v.key),yes=>{yes?rule.values.add(v.key):rule.values.delete(v.key);renderValues(rule);refreshRules(rule.state,rule.state.columns.indexOf(rule)+1);changed();}));
  if(!found.length)rule.list.append(node('p','hint',rule.blocked||(!rule.options.length?'前置条件筛选后为0行，没有可选值。':'没有符合搜索的值。')));
  const count=rule.options.reduce((n,v)=>n+v.count,0),selected=rule.options.filter(v=>rule.values.has(v.key)).reduce((n,v)=>n+v.count,0);
  rule.summary.textContent=rule.blocked||('前置剩'+count+'行；本条件后'+(rule.values.size?'剩'+selected+'行':'待选择')+'。已选 '+rule.values.size+' 项；显示 '+Math.min(100,found.length)+' / '+found.length+' 项。');
 }
 function addRule(state){
  const eligible=state.meta.headers.filter(h=>h.index!==state.meta.fields.flag&&!state.columns.some(c=>c.index===h.index));
  if(!eligible.length)return;
  const rule={state,index:eligible[0].index,values:new Set(),options:[],loading:false,error:'',blocked:''},id='column-filter-'+(++serial);
  const box=node('fieldset','column-filter'),legend=node('legend','','列筛选'),label=node('label','field-title','表头'),select=node('select');label.htmlFor=id;select.id=id;
  for(const h of state.meta.headers.filter(h=>h.index!==state.meta.fields.flag))select.append(new Option(h.letter+' · '+h.label+(h.index===state.meta.fields.brand?'（店铺品牌固定）':''),h.index));
  select.value=rule.index;
  const search=node('input');search.type='search';search.placeholder='搜索筛选内容';search.setAttribute('aria-label',state.name+' 筛选值搜索');
  const tools=node('div','filter-tools'),all=node('button','text-button','全选搜索结果'),clear=node('button','text-button','清空'),remove=node('button','text-button','删除条件');
  for(const button of [all,clear,remove])button.type='button';
  rule.search=search;rule.list=node('div','filter-values');rule.summary=node('p','hint');rule.box=box;
  tools.append(all,clear,remove);box.append(legend,label,select,search,tools,rule.summary,rule.list);state.columns.push(rule);state.ruleBox.append(box);
  select.addEventListener('change',()=>{rule.index=Number(select.value);rule.values.clear();refreshRules(state,state.columns.indexOf(rule));changed();});
  search.addEventListener('input',()=>renderValues(rule));
  all.addEventListener('click',()=>{const q=search.value.trim().toLocaleLowerCase();for(const v of rule.options)if(v.label.toLocaleLowerCase().includes(q))rule.values.add(v.key);renderValues(rule);refreshRules(state,state.columns.indexOf(rule)+1);changed();});
  clear.addEventListener('click',()=>{rule.values.clear();renderValues(rule);refreshRules(state,state.columns.indexOf(rule)+1);changed();});
  remove.addEventListener('click',()=>{const i=state.columns.indexOf(rule);state.columns=state.columns.filter(c=>c!==rule);box.remove();refreshRules(state,i);changed();});
  refreshRules(state,state.columns.indexOf(rule));changed();select.focus();
 }
 function sync(){
  const names=workbook?activeNames():[];$('sheet-filters').hidden=!names.length;
  for(const [name,state] of states)if(!names.includes(name))state.box.remove();
  for(const name of names){
   const meta=workbook.sheets.find(s=>s.name===name);if(!meta?.valid||!meta.headers||!meta.fields)continue;
   let state=states.get(name);
   if(!state){
    state={name,meta,flags:new Set(['RL']),columns:[],loading:false,refreshing:false,generation:0,error:'',brandCount:0};state.box=node('section','sheet-filter-card');state.title=node('h3');
    const flags=node('fieldset','flag-filter'),legend=node('legend','',meta.headers.find(h=>h.index===meta.fields.flag)?.label+'（可多选，默认RL）');
    state.flagBox=node('div','filter-values flag-values');flags.append(legend,state.flagBox);
    const add=node('button','secondary','添加列筛选');add.type='button';add.addEventListener('click',()=>addRule(state));
    state.count=node('p','hint');state.feedback=node('p','hint');state.feedback.setAttribute('role','status');
    state.ruleBox=node('div','column-filter-list');state.box.append(state.title,flags,state.count,state.feedback,state.ruleBox,add);states.set(name,state);loadFlags(state);
   }
   state.title.textContent=name+($('baseline-sheet').value===name?' · 累计基准':'');$('filter-editors').append(state.box);
  }
  if(names.length)$('brand-rule').textContent='Brand = '+$('brand').value+' · Price Flag与列条件见各工作表配置';
  changed();
 }
 function payload(){return activeNames().filter(n=>states.has(n)).map(n=>{const s=states.get(n);return {sheet_name:n,price_flags:[...s.flags],columns:s.columns.map(c=>({column_index:c.index,values:[...c.values]}))};});}
 function invalid(){
  if(pending)return '正在读取表头筛选内容，请稍候。';
  for(const name of activeNames()){
   const s=states.get(name);if(!s)continue;
   if(s.error||s.columns.some(c=>c.error))return name+' 的筛选值读取失败，请重试。';
   if(!s.flags.size)return name+' 请至少选择一个 Price Flag。';
   if(!flagCount(s))return name+' 当前品牌和Price Flag筛选后为0行，请调整条件。';
   if(new Set(s.columns.map(c=>c.index)).size!==s.columns.length)return name+' 同一表头只能设置一个条件，多值请在该条件内选择。';
   if(s.columns.some(c=>!c.values.size))return name+' 请为每个列条件选择内容，或删除该条件。';
  }
  return '';
 }
 function setBusy(busy){
  for(const name of activeNames()){const s=states.get(name);if(!s)continue;s.box.setAttribute('aria-busy',String(s.loading||s.refreshing));for(const el of s.box.querySelectorAll('button,input,select'))el.disabled=busy||s.loading||s.refreshing;for(const c of s.columns){c.box.setAttribute('aria-busy',String(c.loading));if(c.blocked){for(const el of c.box.querySelectorAll('input,button'))if(el!==c.box.querySelector('.filter-tools button:last-child'))el.disabled=true;}}}
  $('filter-preview').disabled=busy||!selectedSheets().length||Boolean(invalid());
  $('filter-preview').textContent=operationButton==='filter-preview'?'预览中…':'预览文件筛选结果';$('filter-preview').setAttribute('aria-busy',String(operationButton==='filter-preview'));
 }
 function reset(){states.clear();cache.clear();$('filter-editors').replaceChildren();$('sheet-filters').hidden=true;$('filter-preview-result').textContent='';}
 return {sync,payload,invalid,setBusy,reset};
})();
