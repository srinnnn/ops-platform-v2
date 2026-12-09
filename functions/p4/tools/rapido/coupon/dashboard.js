import {createQuickNav} from './quick-nav.js';
import {couponFieldGroups} from './field-groups.js';
import {couponWindow} from './time-review.js?v=relative-status-20261026';
import {createTimePanel} from './time-panel.js?v=relative-status-20261026';
import {pageFields} from './fields.js';
import {initNativePanel,openDiskFolder} from '../native-records.js';
import {COMMON,FIXED_RULES,RULE_FIELDS,recordKey,recordFingerprint,ruleFingerprint,inspectRules,reviewState} from './review.js';
import {REFERENCE_SAMPLE,referenceRules} from './reference.js';
import {collectCouponIssues} from './issues.js';
const el=id=>document.getElementById(id);
let state,refreshing=false,page=0,ruleDirty=false,ruleSignature='';
const drafts=new Map();
const draftKey=r=>state.id+':'+recordKey(r);
const PAGE_SIZE=10;
const isExtension=!!globalThis.chrome?.runtime?.id;
const previewState={id:'preview',mode:'idle',phase:'网页预览：请在浏览器扩展中登录后台后读取优惠券',records:[],reviews:{},rules:referenceRules(),visited:[],issues:[],logs:[],total:null};
async function message(type,body={}){if(!isExtension){if(type==='STATE')return previewState;if(type==='HISTORY')return [];throw Error('优惠券读取及保存需要在浏览器扩展中使用。');}const result=await chrome.runtime.sendMessage({channel:'coupon',type,...body});if(!result?.ok)throw Error(result?.error||'插件后台没有响应，请重新打开工作台');return result.value;}
async function action(type,body={}){try{el('message').textContent='';await message(type,body);await refresh();}catch(e){el('message').textContent=e.message;}}
function node(tag,text,className){const n=document.createElement(tag);if(text!=null)n.textContent=text;if(className)n.className=className;return n;}
function statusOf(r){if(state.platform)return state.reviews[recordKey(r)]?.status||'pending';return reviewState(r,state.reviews[recordKey(r)],state.rules);}
const statusText=s=>({pending:'待人工复核',stale:'需重新确认',passed:'✓ 人工通过',problem:'✕ 人工标记有问题'}[s]);
function checksFor(r){return inspectRules(r,state.rules);}
function locateIssue(issue){
  const index=state.records.findIndex(r=>recordKey(r)===issue.recordKey);if(index<0)return;
  el('search').value='';el('filter').value='all';page=Math.floor(index/PAGE_SIZE);renderRows();
  const card=[...el('rows').querySelectorAll('article')].find(n=>n.dataset.key===issue.recordKey);if(!card)return;
  card.querySelector('details').open=true;
  const field=issue.field==='前端隐藏优惠券面额区域'?'订单满()-()':issue.field;
  const target=[...card.querySelectorAll('.field')].find(n=>n.querySelector('dt').textContent===field)||(issue.field==='人工复核'?card.querySelector('.review-box'):card);
  for(let parent=target.closest('details');parent;parent=parent.parentElement?.closest('details'))parent.open=true;
  target.scrollIntoView({block:'center',behavior:'smooth'});target.classList.add('issue-target');setTimeout(()=>target.classList.remove('issue-target'),2500);
}
function renderReadFailures(){
  const list=el('coupon-read-failures');list.replaceChildren();list.hidden=!(state.issues||[]).length;
  for(const issue of state.issues||[])list.append(node('p',`${issue.entry?.name||issue.entry?.number||'优惠券'}：${issue.error||'读取失败，请重试。'}`));
  el('logs').textContent=(state.logs||[]).join('\n')||'等待开始任务。';
}
function populateRules(){
  for(const r of state.records){const type=r.fields['优惠券类型'];if(type&&![...el('scope').options].some(o=>o.value===type))el('scope').add(new Option(type,type));}
  const fields=[...new Set([...RULE_FIELDS,...state.records.flatMap(r=>Object.entries(r.fields).filter(([,v])=>v==='是'||v==='否').map(([k])=>k))])].filter(k=>k!=='是否显示优惠券名称');
  const scope=el('scope').value,signature=JSON.stringify([scope,fields,state.rules]);
  if(ruleDirty||signature===ruleSignature)return;
  ruleSignature=signature;el('ruleFields').replaceChildren();
  for(const field of fields){
    const label=node('label',field),select=node('select');select.dataset.field=field;select.setAttribute('aria-label',field+'参考值');
    if(scope!==COMMON)select.add(new Option('继承通用','inherit'));
    select.add(new Option('不检查',''));select.add(new Option('是','是'));select.add(new Option('否','否'));
    select.value=Object.hasOwn(state.rules[scope]||{},field)?state.rules[scope][field]:scope===COMMON?'':'inherit';
    const fixed=FIXED_RULES[scope]?.[field];
    if(fixed){select.value=fixed;select.disabled=true;label.append(node('small','已确认的固定配置'));}
    select.addEventListener('change',()=>{ruleDirty=true;el('rulesMessage').textContent='有未保存的修改';});label.append(select);
    const sample=REFERENCE_SAMPLE.fields[field],counts=scope===COMMON?sample:sample?.byType[scope];
    if(counts?.total)label.append(node('small',`样本：是 ${counts.yes}，否 ${counts.no}；${counts.yes===counts.no?'同票，请人工核对':'多数占 '+(counts.share*100).toFixed(1)+'%'}`));
    el('ruleFields').append(label);
  }
}
function renderCard(record){
  const card=node('article',null,'coupon'),key=recordKey(record);card.dataset.key=key;
  const heading=node('div',null,'coupon-heading'),title=node('div');title.append(node('h3',record.fields['优惠券名称']||'未命名优惠券'),node('p','现金券编码：'+record.number));
  const badge=node('span',null,'review-status');heading.append(title,badge);
  const grid=node('div',null,'coupon-grid'),left=node('div'),detail=node('details'),summary=node('summary','券配置与人工核查'),columns=node('div',null,'coupon-field-columns');
  const standard=node('div',null,'coupon-field-group coupon-standard'),pending=node('div',null,'coupon-field-group coupon-pending'),standardFields=node('dl',null,'field-list standard-issue-fields'),pendingFields=node('dl',null,'field-list pending-field-grid'),pictures=node('div',null,'pictures'),timeNote=node('p',null,'time-window-note');
  const standardSummary=node('p',null,'hint standard-summary'),normalDetails=node('details',null,'standard-normal-details'),normalFields=node('dl',null,'field-list');
  normalDetails.append(node('summary','查看全部标准规则（含正常项与基础信息）'),normalFields);
  standard.append(node('h4','标准规则'),standardSummary,standardFields,normalDetails);
  pending.append(node('h4','待确认'),node('p','有效期、金额、图片和活动限制等，按本次活动要求确认。','hint'),timeNote,pendingFields,pictures);
  columns.append(standard,pending);detail.append(summary,columns);left.append(detail);detail.open=true;
  const checks=checksFor(record),warningFields=new Set(checks.filter(c=>c.status!=='match').map(c=>c.field)),groups=couponFieldGroups(record);
  if(warningFields.has('前端隐藏优惠券面额区域'))warningFields.add('订单满()-()');
  let standardIssues=0;
  for(const item of groups.standard){
    const issue=item.status?item.status!=='match':item.value===''||item.value==null;
    const line=node('div',null,'field'+(issue?' warning':'')),value=node('dd',item.value===''||item.value==null?'（未读到）':String(item.value));
    if(item.expected)value.append(node('span',`标准：${item.expected} · ${{match:'一致',different:'不一致',unknown:'未读到，待确认'}[item.status]}`,'standard-check '+item.status));
    else value.append(node('span',item.value?'基础信息':'未读到，待确认','sub'));
    line.append(node('dt',item.label),value);(issue?standardFields:normalFields).append(line);if(issue)standardIssues++;
  }
  standardSummary.textContent=standardIssues?`${standardIssues} 项需要核查，正常项已收起。`:'标准规则未发现异常，正常项已收起。';
  normalDetails.hidden=!normalFields.children.length;
  const emptyDetails=node('details',null,'empty-field-details'),emptyFields=node('dl',null,'field-list pending-field-grid'),emptySummary=node('summary');emptyDetails.append(emptySummary,emptyFields);pending.append(emptyDetails);
  for(const {label,value}of groups.pending){
    if(value?.kind==='images'){
      for(const asset of value.items){
        if(!/^https:\/\/(innoimage|innoadmin)\.innourl\.cn\//.test(asset.url))continue;
        const figure=node('figure'),img=node('img'),caption=node('figcaption',label+' · '+asset.caption);img.src=asset.url;img.alt=asset.caption;img.loading='lazy';img.addEventListener('error',()=>{caption.textContent+='（图片加载失败，请核对网络）';});figure.append(img,caption);pictures.append(figure);
      }
    }else{
      const blank=value===''||value==null;
      const line=node('div',null,warningFields.has(label)?'field warning':'field'),actual=node('dd',blank?'（空白）':String(value));
      const check=checks.find(item=>!item.fixed&&item.status!=='match'&&(item.field===label||label==='订单满()-()'&&item.field==='前端隐藏优惠券面额区域'));
      if(check)actual.append(node('span',`${check.field} · 参考：${check.expected} · ${check.status==='unknown'?'未读到，待确认':'与参考不同'}`,'standard-check different'));
      line.append(node('dt',label),actual);
      if(label==='优惠券名称'){normalFields.append(line);continue;}
      (blank&&!warningFields.has(label)?emptyFields:pendingFields).append(line);
    }
  }
  emptyDetails.hidden=!emptyFields.children.length;emptySummary.textContent=`查看空白项（${emptyFields.children.length}）`;
  if(record.warnings?.length){const warnings=node('details',null,'read-warning-details');warnings.append(node('summary',`读取待确认（${record.warnings.length} 项）`));for(const warning of record.warnings)warnings.append(node('p',warning,'warning-note'));left.append(warnings);}
  const alerts=checks.filter(c=>!c.fixed&&c.status!=='match');
  for(const c of alerts){
    if(groups.pending.some(item=>item.label===c.field))continue;
    const line=node('div',null,'field warning');line.append(node('dt',c.field),node('dd',`实际：${c.actual||'未读到'}；参考：${c.expected}。请人工核查。`));standardFields.append(line);standardIssues++;
  }
  standardSummary.textContent=standardIssues?`${standardIssues} 项需要核查`:'未发现标准规则异常';
  standard.classList.toggle('has-standard-issues',standardIssues>0);standardFields.hidden=!standardFields.children.length;
  const right=node('div',null,'review-box');right.append(node('h3','人工确认'));
  const noteLabel=node('label','复核备注'),note=node('textarea');note.placeholder='例如：品牌特殊要求，已确认允许叠加';note.maxLength=state.platform?500:3000;note.rows=3;note.setAttribute('aria-label','复核备注');noteLabel.append(note);right.append(noteLabel);
  const localDraftKey=draftKey(record);
  if(drafts.has(localDraftKey)){note.value=drafts.get(localDraftKey);card.dataset.dirty='1';}
  const controls=node('div',null,'actions'),saved=node('p',null,'save-status');saved.setAttribute('role','status');
  const original=state.platform?.coupon_state?.records?.find(row=>row.key===key);
  const data=original?.data||recordFingerprint(record),rules=original?.rules||ruleFingerprint(record,state.rules),revision=state.coupon_review_revision;
  const save=async status=>{
    for(const b of controls.querySelectorAll('button'))b.disabled=true;saved.textContent='正在保存…';
    try{await message('SAVE_REVIEW',{jobId:state.id,key,status,note:note.value,data,rules,expected_revision:revision});drafts.delete(localDraftKey);card.dataset.dirty='';saved.textContent=state.platform?'已保存到中台':'已保存到本机';await refresh();}
    catch(e){saved.textContent=e.message;}
    finally{for(const b of controls.querySelectorAll('button'))b.disabled=false;}
  };
  note.addEventListener('input',()=>{card.dataset.dirty='1';drafts.set(localDraftKey,note.value);saved.textContent='备注尚未保存';});
  for(const [label,status,cls] of [['✓ 通过','passed','pass'],['✕ 有问题','problem','danger'],['重置为待复核','pending','secondary']]){
    const button=node('button',label,cls);button.addEventListener('click',()=>save(status));controls.append(button);
  }
  const saveNote=node('button','保存备注','secondary');saveNote.addEventListener('click',()=>{const status=statusOf(record);void save(['passed','problem'].includes(status)?status:'pending');});controls.append(saveNote);
  right.append(controls,saved);grid.append(left,right);card.append(heading,grid);
  card.update=()=>{
    const window=couponWindow(record);timeNote.textContent=window.publication.text+' · '+window.stage+(window.reason?'：'+window.reason:'');
    const savedReview=state.reviews[key],status=statusOf(record);badge.textContent=statusText(status);badge.className='review-status '+status;
    if(!card.dataset.dirty&&document.activeElement!==note)note.value=savedReview?.note||'';
    if(status==='stale'&&!card.dataset.dirty)saved.textContent='字段或核对规则已更新，请重新确认。';
  };
  card.dataset.signature=JSON.stringify([state.id,data,rules]);card.update();return card;
}
function renderRows(){
  const query=el('search').value.trim().toLowerCase(),filter=el('filter').value;
  const records=state.records.filter(r=>{
    if(query&&!`${r.number} ${r.fields['优惠券名称']}`.toLowerCase().includes(query))return false;
    const status=statusOf(r);
    return filter==='all'||filter==='pending'&&['pending','stale'].includes(status)||filter===status||filter==='alert'&&(checksFor(r).some(c=>c.status!=='match')||r.warnings?.length||['problem','stale'].includes(status));
  });
  const pages=Math.max(1,Math.ceil(records.length/PAGE_SIZE));page=Math.min(page,pages-1);
  const container=el('rows');container.querySelectorAll(':scope > .empty-note').forEach(n=>n.remove());const old=new Map([...container.querySelectorAll('article')].map(r=>[r.dataset.key,r])),keep=new Set();
  for(const [i,record] of records.slice(page*PAGE_SIZE,(page+1)*PAGE_SIZE).entries()){
    const key=recordKey(record),signature=JSON.stringify([state.id,recordFingerprint(record),ruleFingerprint(record,state.rules),state.coupon_review_revision]);keep.add(key);let card=old.get(key);
    if(!card||card.dataset.signature!==signature){const replacement=renderCard(record);if(card){replacement.querySelector('details').open=card.querySelector('details').open;card.replaceWith(replacement);}card=replacement;}
    card.update();if(container.children[i]!==card)container.insertBefore(card,container.children[i]||null);
  }
  for(const card of [...container.children])if(!keep.has(card.dataset.key))card.remove();
  if(!records.length)container.append(node('p','暂无符合条件的优惠券。','empty-note'));
  el('pageInfo').textContent=`第 ${page+1} / ${pages} 页，共 ${records.length} 张，每页 ${PAGE_SIZE} 张`;
  el('prev').disabled=page===0;el('next').disabled=page===pages-1;
}
async function refresh(){
  if(refreshing)return;refreshing=true;
  try{
    state=await message('STATE');state.rules??={};state.reviews??={};
    el('referenceSummary').textContent='满减券、折扣优惠券按已确认截图中的固定是／否配置核对，固定项不受参考设置影响。其他项目的初始参考' + `来自你提供的 ${REFERENCE_SAMPLE.sampleSize} 张样本：`+Object.entries(REFERENCE_SAMPLE.types).map(([type,n])=>`${type} ${n} 张`).join('、')+'。空白不计入是/否占比；仅作提醒，可人工调整。';
    el('count').textContent=state.records.length;el('total').textContent=state.total??'—';el('pages').textContent=state.visited.length;
    const statuses=state.records.map(statusOf);el('pendingCount').textContent=statuses.filter(s=>['pending','stale'].includes(s)).length;el('passedCount').textContent=statuses.filter(s=>s==='passed').length;el('problemCount').textContent=statuses.filter(s=>s==='problem').length;
    el('readFailureCount').textContent=state.issues.length;el('issuesCount').textContent=state.records.filter(r=>r.warnings?.length).length;
    el('phase').textContent=state.phase+(state.current?' · '+state.current:'');
    const running=state.mode==='running'||state.busy;for(const id of ['start','retry','reset','restore'])el(id).disabled=running;el('pause').disabled=state.mode!=='running';
    populateRules();renderRows();renderReadFailures();timePanel.update(state);quickNav.update(state);
  }catch(e){el('message').textContent=e.message;}finally{refreshing=false;}
}
function showHistoryItem(item){
  const detail=el('history-detail');detail.replaceChildren();
  detail.append(node('h3','任务详情'),node('p',`任务：${item.id} · ${item.phase||''}`));
  if(item.diskManifest){detail.append(node('p','日志目录：'+item.diskManifest.log_path));const open=node('button','打开任务文件夹');open.onclick=()=>openDiskFolder(item.diskManifest).catch(error=>detail.append(node('p',error.message)));detail.append(open);}
  if(item.legacy)detail.append(node('p','此前浏览器缓存记录，仅供查看。'));
  for(const record of item.records||[]){
    const panel=node('details'),summary=node('summary',`${record.number||''} ${record.fields?.['优惠券名称']||'未命名优惠券'}`);
    const saved=item.reviews?.[recordKey(record)];
    panel.append(summary,node('p',`人工复核：${statusText(reviewState(record,saved,item.rules||{}))}`));
    if(saved?.note)panel.append(node('p','备注：'+saved.note));
    const fields=node('dl',null,'field-list');
    const values=record.pageSchema?.length?pageFields(record):record.fields||{};
    for(const [label,value] of Object.entries(values)){
      if(value?.kind==='images')continue;
      const line=node('div',null,'field');line.append(node('dt',label),node('dd',value===''||value==null?'（空白）':String(value)));fields.append(line);
    }
    panel.append(fields);detail.append(panel);
  }
  const issues=collectCouponIssues(item);
  detail.append(node('h3',`异常与差异（${issues.length} 条）`));
  for(const issue of issues)detail.append(node('p',`${issue.type} · ${issue.number||issue.name} · ${issue.field}：${issue.reason}`));
  detail.append(node('h3','任务日志'),node('pre',(item.logs||[]).join('\n')||'暂无日志。'));
}
const quickNav=createQuickNav(el('coupon-quick-nav'),locateIssue);
const timePanel=createTimePanel(el('rows').closest('section'),record=>locateIssue({recordKey:recordKey(record),field:'有效期'}));
initNativePanel();
el('show-logs').addEventListener('click',()=>el('logs-dialog').showModal());
el('show-history').addEventListener('click',async()=>{
  const list=el('history-list');list.replaceChildren(node('p','正在读取历史记录…'));el('history-detail').replaceChildren();el('history-dialog').showModal();
  try{
    const items=await message('HISTORY');list.replaceChildren();
    if(!items.length)list.append(node('p',isExtension?'暂无历史记录，新建任务时会保存旧任务。':'网页预览模式：历史记录需在已安装的浏览器扩展中查看。'));
    for(const item of items){
      const row=node('div',null,'history-entry'),date=item.archivedAt||item.createdAt;
      row.append(node('span',`${date?new Date(date).toLocaleString('zh-CN'):'此前任务'} · ${(item.records||[]).length} 张券 · ${item.phase||''}`));
      const button=node('button','查看');button.setAttribute('aria-label','查看历史任务 '+item.id);button.onclick=()=>showHistoryItem(item);row.append(button);list.append(row);
    }
  }catch(e){list.replaceChildren(node('p',e.message));}
});
for(const button of document.querySelectorAll('[data-close]'))button.addEventListener('click',()=>el(button.dataset.close).close());
el('open').addEventListener('click',()=>{
  if(isExtension){void action('OPEN');return;}
  window.open('https://innoadmin.innourl.cn/inno/bonus.php?from=pre','_blank','noopener');
  el('message').textContent='已请求打开后台登录页。实际提取优惠券，请在同一浏览器中加载新版扩展后使用。';
});
el('start').addEventListener('click',()=>action('START',{limit:Number(el('limit').value)}));
el('pause').addEventListener('click',()=>action('PAUSE'));
el('retry').addEventListener('click',()=>action('RETRY',{limit:0}));
el('reset').addEventListener('click',()=>{page=0;void action('RESET');});el('restore').addEventListener('click',()=>{page=0;void action('RESTORE');});
el('scope').addEventListener('change',()=>{ruleDirty=false;ruleSignature='';populateRules();el('rulesMessage').textContent='';});
el('saveRules').addEventListener('click',async()=>{
  const values={};for(const select of el('ruleFields').querySelectorAll('select'))if(select.value!=='inherit')values[select.dataset.field]=select.value;
  el('saveRules').disabled=true;
  try{await message('SAVE_RULES',{scope:el('scope').value,values});ruleDirty=false;ruleSignature='';el('rulesMessage').textContent='参考规则已保存，仅作提醒';await refresh();}
  catch(e){el('rulesMessage').textContent=e.message;}finally{el('saveRules').disabled=false;}
});
for(const id of ['search','filter'])el(id).addEventListener(id==='search'?'input':'change',()=>{page=0;if(state)renderRows();});
el('prev').addEventListener('click',()=>{page--;renderRows();});el('next').addEventListener('click',()=>{page++;renderRows();});
if(isExtension)chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&(changes['coupon:job']||changes['coupon:referenceRules']||changes['coupon:reviews']))void refresh();});
void refresh();setInterval(()=>void refresh(),2000);

if(!isExtension){const note=node('p','网页预览模式：优惠券需要浏览器扩展读取已登录的后台，请加载扩展后使用本模块。','preview-notice');document.querySelector('header').after(note);}
