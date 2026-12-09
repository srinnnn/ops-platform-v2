import {pageFields} from './fields.js';
const element=(tag,text)=>{const node=document.createElement(tag);if(text!=null)node.textContent=String(text);return node;};
const statusLabel={match:'一致',different:'不一致',unknown:'待确认'};
function valueCell(value){
  const cell=element('td');
  if(value?.kind==='images'){
    for(const asset of value.items||[]){
      let url;try{url=new URL(asset.url);}catch{continue;}
      if(url.protocol!=='https:'||!['innoimage.innourl.cn','innoadmin.innourl.cn'].includes(url.hostname)||url.username||url.password)continue;
      const figure=element('figure'),image=element('img'),caption=element('figcaption',asset.caption||'优惠券图片');
      image.src=url.href;image.alt=asset.caption||'优惠券图片';image.loading='lazy';image.referrerPolicy='no-referrer';image.style.maxWidth='100%';
      image.addEventListener('error',()=>{caption.textContent+='（图片加载失败，请核对网络）';});figure.append(image,caption);cell.append(figure);
    }
  }else cell.textContent=value==null||value===''?'（空白）':String(value);
  return cell;
}
function table(parent,title,rows){
  parent.append(element('h3',title));const list=element('table'),head=element('tr');
  for(const label of ['字段','后台内容','参考标准','中台检查'])head.append(element('th',label));list.append(head);
  for(const row of rows){const tr=element('tr');for(const value of [row.label,row.value,row.expected??'',statusLabel[row.status]||'待人工确认'])tr.append(valueCell(value));list.append(tr);}
  parent.append(list);
}
export function renderCouponReview(container,state,onSave){
  container.replaceChildren();
  const time=state.platform?.coupon_state?.timeReview;
  if(time){
    const section=element('section');section.className='card';section.append(element('h2','有效期时间核查'));
    section.append(element('p',`固定有效期 ${time.fixedCount??'—'} 张 · 领取后有效 ${time.relativeCount??'—'} 张 · 时间待确认 ${time.pendingCount??'—'} 张 · 重叠 ${time.overlapCount??'—'} 组 · 边界相接 ${time.boundaryCount??'—'} 组`));
    section.append(element('p',`时区：${time.timezone??'—'} · 核查时间：${time.computedAt??'—'}`));
    for(const window of time.windows||[]){
      const item=element('div');item.append(element('h3',window.name||window.number));
      item.append(element('p',`${window.publication||'发布状态未读到'} · ${window.stage||'时间待确认'} · ${window.start||'—'} → ${window.end||'—'}`));
      if(window.overlapCount!==undefined)item.append(element('p',`与 ${window.overlapCount} 张券存在时段重叠；与 ${window.boundaryCount??'—'} 张券仅边界相接，请核查活动安排。`));
      if(window.reason)item.append(element('p',window.reason));section.append(item);
    }
    container.append(section);
  }
  for(const row of state.platform?.coupon_state?.records||[]){
    const card=element('section');card.className='card';
    card.append(element('h2',row.record.fields?.['优惠券名称']||row.key));
    if(row.record.publicationStatus)card.append(element('p','发布状态：'+row.record.publicationStatus));
    for(const warning of row.record.warnings||[])card.append(element('p','采集提示：'+warning));
    const standard=(row.checks||[]).map(check=>({label:check.field,value:check.actual,expected:check.expected,status:check.status}));
    const values=pageFields(row.record),pending=Object.entries(values).filter(([label])=>!standard.some(item=>item.label===label)).map(([label,value])=>({label,value}));
    table(card,'标准规则',standard);table(card,'待人工确认',pending);
    const stored=state.reviews?.[row.key]||{},select=element('select');select.setAttribute('aria-label','人工复核意见 '+row.key);
    for(const [value,label]of [['pending','待人工确认'],['passed','人工确认通过'],['problem','人工确认不通过']]){const option=element('option',label);option.value=value;select.append(option);}
    select.value=stored.status||'pending';
    const note=element('textarea');note.maxLength=500;note.value=stored.note||'';note.setAttribute('aria-label','复核说明 '+row.key);
    const save=element('button','保存人工意见');save.onclick=()=>onSave({key:row.key,status:select.value,note:note.value,data:row.data,rules:row.rules,expected_revision:state.coupon_review_revision});
    card.append(select,note,save);container.append(card);
  }
}
