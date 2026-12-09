import {callEngine} from './engine-client.js';
import {Collector} from './collector.js';
import {renderResults,searchResults,clearResults,showPreview} from './result-view.js';
import {Task,loadDirectory,directoryName,openLogDirectory,history,readResult} from './storage.js';
import {initMaterials} from './materials.js';
import {platformTask,collectorContext,submitCapture} from './brand-capture.js';
import {PlatformCapture} from './platform-checkpoint.js';

const $=id=>document.getElementById(id);
document.querySelector('.version').textContent='v'+chrome.runtime.getManifest().version;
const modules={
  direct:{title:'限时折扣复核',note:'单件直降：通过商品大表定位完整款色，原表2优先、原表1补充；逐条核对后台活动价。',roles:['platform','brand','second','master']},
  membership:{title:'满减满折商品清单复核',note:'先筛选并保存品牌原表，再选择工作表。后台编码为空时按商品ID查大表，核验商品名称及唯一款号；核对款号与双向数量，不核价格。',roles:['platform','brand','master'],confirm:'我已确认：所选工作表中已保存的可见商品，就是本次活动范围（覆盖全部颜色尺码）。',preview:true},
  web:{title:'网页日期与参考文案复核',note:'读取微盟生效中任务全量详情，与品牌排期核对日期和参考文案。忽略文案空白，保留数字、标点和表情。',roles:['brand'],web:true},
  coupon:{title:'优惠券复核',note:'固定复核满2000减200（68114886）和满1000减100（68116882），每张券完整采集一次。选择原表工作表和JDE Style列，核对后台名称末尾完整款号及使用规则中的减免金额/实付门槛；同款出现一次即可，其余说明不核对。',roles:['brand'],web:true,preview:true,confirm:'我已确认：所选工作表、款号列和预览款号是本次优惠券应覆盖的商品范围。'},
  'fixed-price':{title:'一口价活动价格核查',note:'可沿用后台一口价与原表D11申请价，或自行填写两份文件的价格列；款色、尺码与商品身份匹配规则不变。',roles:['platform','brand'],confirm:'我已确认：原表D11申请价适用于该款色的所有尺码。'},
};
const labels={platform:'后台配置导出',brand:'品牌原表',second:'品牌原表2',master:'商品大表'};
let current='direct',files={},selection=null,running=false,stopped=false,currentTaskDirectory=null,historyEntries=[],logConnectionAttempted=false;
const reviewFooter=document.querySelector('footer').textContent;
function materialsView(active){
  selectionView(false);
  $('materials-panel').hidden=!active;document.querySelector('.workbench').hidden=active;
  $('reconnect-log').hidden=active;$('show-history').hidden=active;
  document.querySelector('.eyebrow').textContent=active?'素材管理':'本机复核';
  document.querySelector('footer').textContent=active?'素材索引保存在当前浏览器的本机存储中。读取目录、查询和导出不创建复核任务。':reviewFooter;
  window.history.replaceState(null,'',location.pathname+location.search+(active?'#materials':''));
}
function selectionView(active){
  $('selection-panel').hidden=!active;
  document.body.classList.toggle('selection-active',active);
}
function selectSelection(){
  if(running)return;
  materialsView(false);selectionView(true);
  document.querySelector('.workbench').hidden=true;
  $('reconnect-log').hidden=true;$('show-history').hidden=true;
  $('module-title').textContent='选品汇总';$('module-note').textContent='';
  activateModule('selection');
  const frame=$('selection-frame');if(!frame.hasAttribute('src'))frame.src=frame.dataset.src;
  window.history.replaceState(null,'',location.pathname+location.search+'#selection');
}
const text=value=>value==null?'':typeof value==='object'?JSON.stringify(value):String(value);
function element(tag,value,className){const el=document.createElement(tag);if(value!==undefined)el.textContent=text(value);if(className)el.className=className;return el;}
function status(message,error=false){$('status').textContent=message;$('status').classList.toggle('error',error);}
function activateModule(id){
  for(const button of $('modules').children){const active=button.dataset.module===id;button.classList.toggle('active',active);button.setAttribute('aria-current',active?'page':'false');}
}
function invalidate(){selection=null;$('confirmed').checked=false;$('preview-result').textContent='文件或参数变化后须重新预览并确认。';clearResults();currentTaskDirectory=null;$('open-task-folder').disabled=true;}
function field(label,id,kind='text',value=''){
  const box=element('div',undefined,'field');const title=element('label',label);title.htmlFor=id;
  const input=document.createElement(kind==='select'?'select':'input');input.id=id;if(kind!=='select')input.type=kind;input.value=value;
  input.addEventListener('input',invalidate);box.append(title,input);$('parameters').append(box);return input;
}
function mode(){return current==='direct'?($('price-mode')?.value||'direct'):current;}
function config(){
  if(mode()==='legacy')return {...modules.direct,roles:['platform','brand'],confirm:'我已确认：品牌活动价适用于该款色的所有尺码。'};
  if(mode()==='direct')return {...modules.direct,preview:true,confirm:'我已确认：原表1工作表和价格列、原表2表头及价格列与预览一致。原表1已在Excel中更新并保存，允许使用其中已保存的SAP公式结果。'};
  if(current==='fixed-price'&&$('fixed-price-mode')?.value==='custom')return {...modules[current],preview:true,confirm:'我已确认：两份文件的价格列与预览正确，原表所选价格适用于该款色的所有尺码。'};
  return modules[current];
}
function buildFields(){
  files={};invalidate();$('file-fields').replaceChildren();$('parameters').replaceChildren();$('parameters').className='parameters';
  const cfg=config();
  for(const role of cfg.roles){
    const box=element('div',undefined,'field'),label=element('label',labels[role]);label.htmlFor='file-'+role;
    const input=document.createElement('input');input.type='file';input.accept='.xlsx';input.id='file-'+role;
    const note=element('small',role==='brand'&&current==='coupon'?'自行选择工作表和JDE Style列；读取该列全部商品行（含隐藏行），不按申请券字段筛选':role==='second'?'自行选择原表2工作表':role==='brand'&&mode()==='legacy'?'1017-1018社群选品工作表':'选择对应角色的原始 .xlsx 文件');
    input.addEventListener('change',async()=>{
      files[role]=input.files[0];invalidate();
      const needsSheet=role==='brand'&&(['membership','coupon','fixed-price'].includes(current)||mode()==='direct')||role==='second'&&mode()==='direct';
      const sheetId=mode()==='direct'?(role==='second'?'source2-sheet':'source1-sheet'):current==='fixed-price'?'fixed-brand-sheet':'sheet';
      if(needsSheet){
        $(sheetId).replaceChildren();if(current==='coupon')$('coupon-column').replaceChildren();if(mode()==='direct'&&role==='brand')$('source1-price-column').replaceChildren();
      }
      if(needsSheet&&files[role]){
        const file=files[role],module=current,selectedMode=mode();try{
          status('正在读取工作表…');const data=await callEngine({operation:'sheets'}, {brand:file});
          if(files[role]!==file||current!==module||mode()!==selectedMode)return;
          $(sheetId).replaceChildren(...(module!=='membership'?[new Option('请选择工作表','')]:[]),...data.sheets.map(name=>new Option(name,name)));status(selectedMode==='direct'?'请选择两份原表的工作表和价格列，再预览确认。':module==='fixed-price'?'请选择原表工作表。':module==='coupon'?'请选择工作表和JDE Style列，再预览款号。':'请选择工作表并预览可见范围。');
        }catch(error){status(error.message,true);}
      }
    });box.append(label,input,note);$('file-fields').append(box);
  }
  if(['membership','coupon'].includes(current))field('品牌工作表','sheet','select');
  if(current==='coupon'){
    field('JDE Style所在列','coupon-column','select');
    $('sheet').addEventListener('change',()=>guard(loadCouponColumns));
  }
  if(mode()==='direct'){
    field('原表1工作表','source1-sheet','select');
    field('原表1价格列','source1-price-column','select');
    $('source1-sheet').addEventListener('change',()=>guard(loadFirstPriceColumns));
    field('原表2工作表','source2-sheet','select');
    const input=field('原表2价格列的表头名称','second-price-header');
    input.placeholder='例如：单件折扣（填写表头名称，不是列字母）';
    $('parameters').append(element('p','原表1 SAP公式：固定读取Excel已保存的SAP公式结果。请先在Excel中更新并保存原表1。','hint'));
  }
  if(current==='fixed-price'){
    field('原表工作表','fixed-brand-sheet','select');
    const select=field('价格列选择方式','fixed-price-mode','select');
    select.append(new Option('沿用原规则：一口价 / D11申请价','preset'),new Option('自行填写两份文件的价格列','custom'));
    const platform=field('后台价格列（Sheet0，如 H）','platform-price-column');platform.placeholder='填写Excel列字母';
    const brand=field('原表价格列（所选工作表，如 Z、FC）','brand-price-column');brand.placeholder='填写Excel列字母';
    const update=()=>{const custom=select.value==='custom';platform.parentElement.hidden=!custom;brand.parentElement.hidden=!custom;$('preview-area').hidden=!custom;$('confirmation-text').textContent=config().confirm;};
    select.addEventListener('change',()=>{invalidate();update();});update();
  }
  if(current==='web'){const year=field('排期年份（明确填写）','year','number');year.min='2000';year.max='2100';}
  $('confirmation-row').hidden=!cfg.confirm;$('confirmation-text').textContent=config().confirm||'';
  $('preview-area').hidden=!config().preview;$('web-source').hidden=!cfg.web;
  $('preview').textContent=mode()==='direct'?'预览并核实两份原表的价格列':current==='fixed-price'?'预览并核实两份文件的价格列':current==='coupon'?'预览并核实款号列':'预览并核实原表范围';
}
async function loadFirstPriceColumns(){
  const file=files.brand,sheet=$('source1-sheet').value,control=$('source1-price-column');
  control.replaceChildren(new Option('请先选择工作表',''));invalidate();if(!file||!sheet)return;
  control.replaceChildren(new Option('正在读取可选列…',''));
  status('正在识别原表1表头和可选价格列…');
  let data;
  try{data=await callEngine({operation:'direct-first-columns',options:{sheet}},{brand:file});}
  catch(error){
    if(mode()==='direct'&&files.brand===file&&$('source1-sheet').value===sheet&&$('source1-price-column')===control)control.replaceChildren(new Option('读取失败，请查看下方提示',''));
    throw error;
  }
  if(mode()!=='direct'||files.brand!==file||$('source1-sheet').value!==sheet||$('source1-price-column')!==control)return;
  control.replaceChildren(new Option('请选择原表1价格列',''),...data.columns.map(c=>new Option(`${c.column}列 · ${c.header.replace(/\s+/g,' ')}`,c.column)));
  status(`原表1在第${data.header_row}行识别到表头，请选择价格列。`);
}
function firstPriceSelection(){
  const options={source1_sheet:$('source1-sheet').value,source1_price_column:$('source1-price-column').value,source2_sheet:$('source2-sheet').value};
  if(!options.source1_sheet||!options.source1_price_column)throw new Error('请先选择原表1工作表和价格列');
  if(!options.source2_sheet)throw new Error('请先选择原表2工作表');
  return options;
}
async function loadCouponColumns(){
  const file=files.brand,sheet=$('sheet').value,control=$('coupon-column');
  control.replaceChildren();invalidate();if(!file||!sheet)return;
  status('正在读取所选工作表的列…');
  const data=await callEngine({operation:'coupon-columns',options:{sheet}},{brand:file});
  if(current!=='coupon'||files.brand!==file||$('sheet').value!==sheet||$('coupon-column')!==control)return;
  control.replaceChildren(new Option('请选择JDE Style列',''),...data.columns.map(c=>new Option(`${c.column}列 · ${c.samples.join(' / ')}`,c.column)));
  status('请选择JDE Style列，再预览核实款号。');
}
function selectModule(id){
  if(running)return;
  materialsView(false);
  current=id;$('module-title').textContent=modules[id].title;$('module-note').textContent=modules[id].note;
  activateModule(id);
  $('module-options').replaceChildren();
  if(id==='direct'){
    const box=element('div',undefined,'module-mode'),label=element('label','复核模板');label.htmlFor='price-mode';
    const select=document.createElement('select');select.id='price-mode';
    for(const [value,title]of [['direct','单件直降（四文件）'],['legacy','原两文件活动价模板']]){const option=element('option',title);option.value=value;select.append(option);}
    select.onchange=buildFields;box.append(label,select);$('module-options').append(box);
  }
  buildFields();status('选择复核文件后开始。');if(modules[id].web)refreshTabs().catch(error=>status(error.message,true));
  if(!logConnectionAttempted)connectLogs().catch(error=>status(error.message,true));
}
async function refreshTabs(){
  const tabs=await chrome.tabs.query({url:'https://master.weimob.com/*'});$('source-tab').replaceChildren();
  for(const tab of tabs){const option=element('option',(tab.title||'微盟后台')+' · '+tab.id);option.value=tab.id;$('source-tab').append(option);}
  if(!tabs.length){const option=element('option','未找到微盟后台，请先登录再刷新');option.value='';$('source-tab').append(option);}
}
function lock(value){
  running=value;
  for(const control of document.querySelectorAll('nav button,.inputs input,.inputs select,.inputs button,#reconnect-log,#show-history'))control.disabled=value;
  $('open-task-folder').disabled=!currentTaskDirectory?.native;
  $('cancel').disabled=false;$('cancel').hidden=!value||!config().web;
}
async function preview(){
  if(current==='coupon'){
    if(!files.brand)throw new Error('请先选择品牌原表');
    const sheet=$('sheet').value,column=$('coupon-column').value;
    if(!sheet||!column)throw new Error('请先选择工作表和JDE Style列');
    invalidate();lock(true);status('正在预览款号列…');
    try{
      const data=await callEngine({operation:'coupon-preview',options:{sheet,column}},{brand:files.brand});
      selection=data;showPreview({'工作表':data.sheet,'款号列':data.column,'表头':data.header,'有效款号行数':data.brand_rows,'去重款号数':data.brand_styles,'无效内容行数':data.invalid_rows,'款号样例':data.samples,'读取范围':data.scope});
      $('preview-result').textContent=`${data.sheet} · ${data.column}列「${data.header}」 · 表头第${data.header_row}行\n有效款号${data.brand_rows}行，去重${data.brand_styles}款，无效内容${data.invalid_rows}行。\n样例：${data.samples.map(s=>`第${s.row}行 ${s.style}`).join('；')}\n${data.scope}`;
      status('请核实工作表、列和款号样例，再勾选确认。');
    }finally{lock(false);}
    return;
  }
  if(mode()==='direct'){
    if(!files.second)throw new Error('请先选择品牌原表2');
    const header=$('second-price-header').value.trim();
    if(!header){$('second-price-header').focus();throw new Error('请填写原表2价格列的表头名称，例如：单件折扣');}
    if(!files.brand)throw new Error('请先选择品牌原表1');
    const firstSelection=firstPriceSelection();
    invalidate();lock(true);status('正在识别原表2表头并预览价格…');
    try{
      const data=await callEngine({operation:'direct-preview',options:{second_price_header:header,source1_sap_mode:'saved',...firstSelection}},{second:files.second,brand:files.brand});
      selection=data;showPreview(data);
      $('preview-result').textContent=`原表2：${data.sheet} · 第${data.header_row}行表头 · ${data.column}列「${data.header}」\n共${data.rows}行；无效金额${data.invalid_prices}行，相关记录仍按原规则提示待确认。\n样例：${data.samples.map(s=>`第${s.row}行 ${s.value}`).join('；')}`;
      if(data.source1_saved_sap){const s=data.source1_saved_sap;$('preview-result').textContent+=`\n原表1：${s.sheet} · 第${s.header_row}行表头 · ${s.price_column}列「${s.price_header}」\n价格样例：${s.price_samples.map(x=>`第${x.row}行 ${x.value}`).join('；')}；无效金额${s.invalid_prices}行。\nSAP公式${s.formula_rows}行，已保存有效结果${s.valid_saved_results}行，无效结果${s.invalid_saved_results}行。\nSAP样例：${s.samples.map(x=>`第${x.row}行 ${x.value}`).join('；')}\n请确认原表1已在Excel中更新并保存；插件不会重新计算外部公式。`;}
      status('请核实两份原表的工作表、表头与价格列，再勾选确认。');
    }finally{lock(false);}
    return;
  }
  if(!files.brand)throw new Error('请先选择品牌原表');
  if(current==='fixed-price'&&!files.platform)throw new Error('请先选择后台配置导出表');
  const module=current,brand=files.brand,options=module==='fixed-price'?fixedPriceColumns():{sheet:$('sheet').value};
  invalidate();lock(true);status(module==='fixed-price'?'正在预览两份文件的价格列…':'正在预览品牌原表…');
  try{
    const data=await callEngine({operation:module==='fixed-price'?'fixed-price-preview':'membership-preview',options},module==='fixed-price'?{platform:files.platform,brand}:{brand});
    selection=data;
    if(module==='fixed-price'){
      const p=data.platform_selection,b=data.brand_selection;
      showPreview({platform_price:`${p.sheet} · ${p.column}列「${p.header}」`,brand_price:`${b.sheet} · ${b.column}列「${b.header}」`,notices:[...p.samples.map(s=>`后台第${s.row}行：${s.value}`),...b.samples.map(s=>`原表第${s.row}行：${s.value}`),`无效金额：后台${p.invalid_prices}行，原表${b.invalid_prices}行；相关记录仍按原规则提示待确认。`]});
      $('preview-result').textContent=`后台：${p.sheet} · ${p.column}列「${p.header}」\n原表：${b.sheet} · ${b.column}列「${b.header}」\n价格样例见右侧详情；无效金额：后台${p.invalid_prices}行，原表${b.invalid_prices}行。`;
    }else{
      showPreview(data);$('preview-result').textContent=`${data.sheet} · 第${data.header_row}行表头 · 可见 ${data.visible_rows} 行 · 隐藏不参与 ${data.hidden_rows_excluded} 行 · 唯一款号 ${data.style_count} 个`;
    }
    status('请核实预览，再勾选范围与尺码确认。');
  }finally{lock(false);}
}
function fixedPriceColumns(){
  const options={brand_sheet:fixedBrandSheet()};
  for(const [role,name]of [['platform','后台'],['brand','原表']]){
    const input=$(role+'-price-column'),value=input.value.trim().toUpperCase();
    const number=[...value].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
    if(!/^[A-Z]{1,3}$/.test(value)||number>16384){input.focus();throw new Error(name+'价格列请只填写Excel列字母，例如 H、Z、FC；不要填写表头名称、数字或Z2这样的单元格地址。');}
    options[role+'_column']=value;
  }
  return options;
}
function fixedBrandSheet(){
  const sheet=$('fixed-brand-sheet').value;
  if(!sheet)throw new Error('请先选择一口价原表工作表');
  return sheet;
}
async function start(){
  if(platformTask()){
    if(running)return;
    lock(true);stopped=false;
    try{
      const context=await collectorContext('columbia');
      if(!['web','coupon'].includes(context.operation))throw Error('此任务由中台计算，无需本机采集');
      const tabId=Number($('source-tab').value);if(!tabId)throw Error('请选择已登录的微盟后台标签页');
      const capture=new PlatformCapture(context,{event:async event=>status(event),stopped:()=>stopped,confirm:()=>collectorContext('columbia',context.task_id)});
      await capture.collect(tabId);
      const task=await capture.upload(submitCapture);
      render(task.result,task.task_id,{browser_module:context.operation});status('复核结束：'+task.result.summary.status);
    }catch(error){status(error.message,true);}finally{lock(false);}
    return;
  }
  if(running)return;const cfg=config(),active=mode();
  for(const role of cfg.roles)if(!files[role])throw new Error('缺少文件：'+labels[role]);
  if(cfg.preview&&!selection)throw new Error(active==='direct'?'请先识别并预览原表2表头及价格列':active==='coupon'?'请先预览并核实款号列':'请先预览品牌价格列或可见范围');
  if(cfg.confirm&&!$('confirmed').checked)throw new Error('请先核实并勾选确认');
  const options={confirmed:$('confirmed').checked,selection};
  if(active==='direct'){options.second_price_header=$('second-price-header').value.trim();options.source1_sap_mode='saved';Object.assign(options,firstPriceSelection());}
  if(active==='fixed-price'){options.price_columns_mode=$('fixed-price-mode').value;options.brand_sheet=fixedBrandSheet();}
  if(active==='web'){options.year=Number($('year').value);if(!Number.isInteger(options.year)||options.year<2000||options.year>2100)throw new Error('请填写明确的排期年份（2000—2100）');}
  const tabId=Number($('source-tab').value);if(cfg.web&&!tabId)throw new Error('请选择已登录的微盟后台标签页');
  let task,token;lock(true);stopped=false;clearResults();
  try{
    const lease=await chrome.runtime.sendMessage({type:'lock'});if(lease.error)throw new Error(lease.error);token=lease.token;
    task=await Task.create(active,modules[current].title,files,options);currentTaskDirectory=task.directory;$('open-task-folder').disabled=false;status('正在处理，首次启动本地引擎可能需要稍候…');
    await task.confirmP4();
    const request={operation:'review',module:active,options};
    if(cfg.web){
      const checkpoint=()=>{if(stopped)throw new Error('用户已停止采集，未完成复核');};
      const collector=new Collector(tabId,async(event,detail)=>{await task.event(event,detail);status(event);},checkpoint,()=>task.confirmP4());
      const records=active==='coupon'?await collector.coupons():await collector.web();checkpoint();
      await task.captured(records,active);request.capture=records;
    }
    await task.confirmP4();
    const data=await callEngine(request,files);await task.finish(data);render(data,task.manifest.task_id,task.manifest);
    status('复核结束：'+data.summary.status);
  }catch(error){
    if(!task&&error.task){task=error.task;currentTaskDirectory=task.directory;$('open-task-folder').disabled=false;}
    let message=error.message;
    if(task&&!error.taskFailureSaved){try{if(error.detail)await task.event('引擎异常详情',{message:error.message,traceback:error.detail});await task.fail(error);}catch(saveError){message+='；保存失败：'+saveError.message;}}
    status(message,true);
  }finally{if(token)await chrome.runtime.sendMessage({type:'unlock',token}).catch(()=>{});lock(false);}
}
function render(data,location,context={}){
  if(!$('materials-panel').hidden){
    materialsView(false);
    $('module-title').textContent=modules[current].title;$('module-note').textContent=modules[current].note;
    activateModule(current);
  }
  renderResults(data,'任务编号：'+location+'\n日志目录：'+(context.log_path||directoryName()+' / '+location),{module:current,...context});
}
async function showHistory(){
  historyEntries=await history();
  const names=[...new Set(historyEntries.map(e=>e.manifest.module).filter(Boolean))];
  $('history-module').replaceChildren(new Option('全部功能',''),...names.map(name=>new Option(name,name)));
  for(const id of ['history-date','history-module','history-state','history-search'])$(id).value='';
  renderHistory();$('history-dialog').showModal();
}
function historyState(state=''){
  if(/失败|未完成|运行中|中断|等待复核/.test(state))return 'unfinished';
  if(/待确认|不适用|未执行/.test(state))return 'pending';
  if(/差异|不一致|未找到/.test(state))return 'difference';
  if(/一致|通过|跳过/.test(state))return 'passed';return 'pending';
}
function renderHistory(){
  const date=$('history-date').value,module=$('history-module').value,state=$('history-state').value,query=$('history-search').value.trim().toLowerCase();
  const entries=historyEntries.filter(({name,manifest})=>(!date||String(manifest.started_at||'').slice(0,10)===date)&&(!module||manifest.module===module)&&(!state||historyState(manifest.state)===state)&&(!query||[name,manifest.task_id,manifest.module,manifest.state,manifest.error,...(manifest.inputs||[]).map(f=>f.filename)].join(' ').toLowerCase().includes(query)));
  $('history-list').replaceChildren();$('history-count').textContent='共 '+historyEntries.length+' 次任务，当前显示 '+entries.length+' 次';
  for(const {name,manifest,handle,legacy}of entries){
    const item=element('div',undefined,'history-item'),info=element('div');info.append(element('strong',manifest.module||name),element('p',(manifest.started_at||name)+' · '+(manifest.state==='运行中'?'未完成（运行中或此前中断）':manifest.state)),element('p','任务编号：'+(manifest.task_id||name)),element('p',manifest.inputs?.map(f=>f.filename).join(' / ')||manifest.error||''),element('p',legacy?'旧版日志，只读查看':handle.displayPath||manifest.log_path||name));
    const button=element('button','查看复核结果');button.onclick=()=>guard(async()=>{
      let data;try{data=await readResult(handle);}catch(error){if(error.name!=='NotFoundError')throw error;}
      if(data){
        if(!manifest.finished_at||/失败|未完成|运行中|等待复核/.test(manifest.state||'')){
          data={...data,summary:{...data.summary,engine_status:data.summary?.status,status:'任务未完成，结果仅供排查：'+manifest.state}};
        }
        currentTaskDirectory=handle;$('open-task-folder').disabled=!handle.native;render(data,name,{...manifest,module:manifest.browser_module});$('history-dialog').close();status('正在查看历史任务：'+name);
      }
      else{let details=item.querySelector('pre');if(!details){details=element('pre',undefined,'history-log');item.append(details);}details.textContent='任务编号：'+(manifest.task_id||name)+'\n复核功能：'+(manifest.module||'历史复核任务')+'\n状态：'+(manifest.state||'未完成')+'\n输入文件：'+(manifest.inputs?.map(f=>f.filename).join(' / ')||'—')+'\n问题原因：'+(manifest.error||'任务没有保存完整结果，不能作为通过结论');}
    });const actions=element('div',undefined,'history-actions'),open=element('button','打开任务文件夹');open.disabled=!handle.native;open.onclick=()=>guard(()=>openLogDirectory(handle));actions.append(button,open);item.append(info,actions);$('history-list').append(item);
  }
  if(!entries.length)$('history-list').append(element('p','没有符合筛选条件的任务。','empty'));
}
async function guard(fn){try{await fn();}catch(error){status(error.message,true);}}
for(const [id,cfg]of Object.entries(modules)){const button=element('button',cfg.title);button.dataset.module=id;button.onclick=()=>selectModule(id);$('modules').append(button);}
const materials=initMaterials(value=>{
  running=value;
  for(const control of document.querySelectorAll('nav button,#reconnect-log,#show-history'))control.disabled=value;
});
const materialsButton=element('button','素材索引');materialsButton.dataset.module='materials';
function selectMaterials(){
  if(running)return;
  materialsView(true);
  $('module-title').textContent='素材索引';$('module-note').textContent='按货号查找素材位置，保留文件夹完整名称；在有货盘的电脑上增量追加新路径。';
  activateModule('materials');
  materials.show().catch(error=>{$('materials-status').textContent=error.message;$('materials-status').classList.add('error');});
}
materialsButton.onclick=selectMaterials;
$('modules').append(materialsButton);
const selectionButton=element('button','选品汇总');selectionButton.dataset.module='selection';selectionButton.onclick=selectSelection;$('modules').append(selectionButton);
$('open-task-folder').onclick=()=>guard(()=>openLogDirectory(currentTaskDirectory));
async function connectLogs(){logConnectionAttempted=true;await loadDirectory();status('日志组件已连接。');}
$('reconnect-log').onclick=()=>guard(connectLogs);
for(const id of ['history-date','history-module','history-state','history-search'])$(id).addEventListener('input',renderHistory);
$('show-history').onclick=()=>guard(showHistory);$('close-history').onclick=()=>$('history-dialog').close();
$('refresh-tabs').onclick=()=>guard(refreshTabs);$('preview').onclick=()=>guard(preview);$('start').onclick=()=>guard(start);$('search').oninput=searchResults;
$('cancel').onclick=()=>{stopped=true;$('cancel').disabled=true;status('正在停止采集，已采集部分将保留；本次不会判为通过。');};
window.addEventListener('beforeunload',event=>{if(running){event.preventDefault();event.returnValue='';}});
if(platformTask()){
  collectorContext('columbia').then(context=>{
    if(!['web','coupon'].includes(context.operation))throw Error('此任务由中台计算，无需本机采集');
    selectModule(context.operation);
    for(const id of ['file-fields','parameters','preview-area'])$(id).hidden=true;
    for(const button of $('modules').querySelectorAll('button'))button.disabled=true;
    status('请选择已登录的后台标签页，继续原任务采集。');
  }).catch(error=>status(error.message,true));
}else if(location.hash==='#selection')selectSelection();else if(location.hash==='#materials')selectMaterials();else selectModule('direct');
