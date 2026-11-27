import {inspectRules,recordKey} from './review.js';
import {couponFieldGroups} from './field-groups.js';
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
export function createQuickNav(container,locate){
  const title=node('h3','异常快速定位'),count=node('p',null,'hint'),list=node('div',null,'quick-nav-list'),empty=node('p','未发现配置异常','hint'),pager=node('div',null,'pagination'),prev=node('button','上一页'),info=node('span'),next=node('button','下一页');pager.append(prev,info,next);container.append(title,count,list,empty,pager);
  let items=[],page=0,selected='',signature='';
  function render(){
    const pages=Math.max(1,Math.ceil(items.length/10));page=Math.max(0,Math.min(page,pages-1));list.replaceChildren();
    for(const item of items.slice(page*10,page*10+10)){
      const button=node('button',null,'quick-nav-item'+(selected===item.id?' selected':''));button.type='button';button.dataset.issueId=item.id;button.setAttribute('aria-label',`定位 ${item.name||item.number} ${item.field}`);button.title=`${item.name} / ${item.number} / ${item.field}`;
      button.append(node('strong',item.name||item.number||'未命名优惠券'),node('span',item.number||'编码未读到','sub'),node('span',item.field,'quick-nav-field'),node('span',item.identity?'后台值未读到，请核查':`实际：${item.actual||'未读到'} → ${item.fixed?'标准':'参考'}：${item.expected}`,'quick-nav-difference'));
      button.onclick=()=>{selected=item.id;render();locate({recordKey:item.key,field:item.field});};list.append(button);
    }
    count.textContent=`${items.length} 项 · ${new Set(items.map(item=>item.key)).size} 张券`;empty.hidden=items.length>0;pager.hidden=items.length<=10;info.textContent=`${page+1} / ${pages}`;prev.disabled=!page;next.disabled=page===pages-1;
  }
  prev.onclick=()=>{page--;render();};next.onclick=()=>{page++;render();};
  return {update(state){
    const nextItems=[];
    for(const record of state.records||[]){
      const key=recordKey(record),base={key,name:record.fields?.['优惠券名称']||'',number:record.number||''};
      for(const check of inspectRules(record,state.rules||{}))if(check.status!=='match')nextItems.push({...base,...check,id:key+':'+check.field});
      for(const item of couponFieldGroups(record).standard)if(item.identity&&(item.value===''||item.value==null))nextItems.push({...base,field:item.label,identity:true,id:key+':'+item.label});
    }
    const value=JSON.stringify(nextItems);if(value===signature)return;signature=value;items=nextItems;if(!items.some(item=>item.id===selected))selected='';render();
  }};
}
