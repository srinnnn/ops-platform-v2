import {analyzeCouponTimes,timePairPage,formatCouponTime} from './time-review.js?v=relative-status-20261026';
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
export function createTimePanel(before,locate){
  const section=node('section',null,'coupon-time-panel');section.id='coupon-time-review';section.append(node('h2','02 有效期时间核查'));
  section.append(node('p','固定有效期自动比较重叠；领取后生效的券单独列出，其实际日期取决于每次领取时间。已读取的未发布券和未来开始的券也会核查。','hint'));
  const summary=node('p',null,'time-summary'),scope=node('p',null,'hint'),toolbar=node('div',null,'actions'),search=node('input'),filter=node('select');search.type='search';search.placeholder='搜索券名或编码';search.setAttribute('aria-label','时间核查搜索');
  filter.setAttribute('aria-label','时间核查范围');for(const [value,label]of [['all','全部已读取券'],['unpublished','涉及未发布券'],['upcoming','涉及尚未开始的券']]){const option=node('option',label);option.value=value;filter.append(option);}toolbar.append(search,filter);
  const scroll=node('div',null,'time-table-scroll'),table=node('table'),thead=node('thead'),header=node('tr'),body=node('tbody'),empty=node('p',null,'empty');
  header.append(...['优惠券 A','优惠券 B','重叠起止时间（北京时间）','核查提醒'].map(text=>node('th',text)));thead.append(header);table.append(thead,body);scroll.append(table);
  const pager=node('div',null,'pagination'),prev=node('button','上一页'),pageInfo=node('span'),next=node('button','下一页');pager.append(prev,pageInfo,next);
  const checklist=node('details'),listSummary=node('summary','查看时间清单（含未发布、尚未开始和时间待确认）'),list=node('div'),listPager=node('div',null,'pagination'),listPrev=node('button','上一页'),listInfo=node('span'),listNext=node('button','下一页');listPager.append(listPrev,listInfo,listNext);checklist.append(listSummary,list,listPager);
  section.append(summary,scope,toolbar,scroll,empty,pager,checklist);before.before(section);
  let state,analysis=null,signature='',page=0,listPage=0;
  function matches(item){const q=search.value.trim().toLowerCase();return (!q||`${item.record.number||''} ${item.record.fields?.['优惠券名称']||''}`.toLowerCase().includes(q))&&(filter.value==='all'||filter.value==='unpublished'&&item.publication.unpublished||filter.value==='upcoming'&&item.stage==='尚未开始');}
  function couponCell(item){const cell=node('td'),button=node('button',item.record.fields?.['优惠券名称']||item.record.number||'未命名优惠券','text');button.onclick=()=>locate(item.record);cell.append(button,node('span',item.record.number||'编码未读到','sub'),node('span',item.publication.text+' · '+item.stage,'sub'),node('span',item.startText+' → '+item.endText,'sub'));return cell;}
  function renderList(){
    const items=analysis.windows.filter(matches),pages=Math.max(1,Math.ceil(items.length/20));listPage=Math.max(0,Math.min(listPage,pages-1));list.replaceChildren();
    for(const item of items.slice(listPage*20,listPage*20+20)){
      const row=node('div',null,'time-check-row'),name=node('button',`${item.record.fields?.['优惠券名称']||'未命名优惠券'} · ${item.record.number||'编码未读到'}`,'text');name.onclick=()=>locate(item.record);
      row.append(name,node('p',`${item.publication.text} · ${item.stage}`),node('p',item.start!==undefined?`${formatCouponTime(item.start)} → ${formatCouponTime(item.end)}`:item.reason));
      if(item.start!==undefined)row.append(node('p',`与 ${item.overlapCount} 张券存在时段重叠，${item.boundaryCount} 张券仅边界相接。`,'hint'));list.append(row);
    }
    if(!items.length)list.append(node('p','当前范围没有记录。','empty'));listInfo.textContent=`${listPage+1} / ${pages} · ${items.length} 张`;listPrev.disabled=!listPage;listNext.disabled=listPage===pages-1;
  }
  function render(){
    if(!analysis)return;
    const result=timePairPage(analysis,{query:search.value,filter:filter.value,page});page=result.page;body.replaceChildren();
    for(const pair of result.items){const row=node('tr',null,pair.boundary?'time-boundary':'time-overlap');row.append(couponCell(pair.a),couponCell(pair.b),node('td',`${formatCouponTime(pair.start)}\n→ ${formatCouponTime(pair.end)}`),node('td',pair.boundary?'仅交界时刻相同，是否同时有效需核查后台时间边界。':'两张券有效期存在交集，请核查活动安排；不自动判定配置错误。'));body.append(row);}
    empty.hidden=result.total>0;empty.textContent=state?.mode==='done'?'本次已读取范围内，当前筛选没有可确认的时间重叠。':'当前已读取范围内没有可确认的时间重叠；尚未读取的券未参与核查。';
    pageInfo.textContent=`${page+1} / ${result.pages} · ${result.total} 组`;prev.disabled=!page;next.disabled=page===result.pages-1;renderList();
  }
  search.oninput=filter.onchange=()=>{page=listPage=0;render();};prev.onclick=()=>{page--;render();};next.onclick=()=>{page++;render();};listPrev.onclick=()=>{listPage--;renderList();};listNext.onclick=()=>{listPage++;renderList();};
  return {update(value){
    state=value;const key=JSON.stringify([Math.floor(Date.now()/60000),value.records.map(record=>[record.url,record.number,record.fields,record.publicationStatus])]);
    if(key!==signature){analysis=analyzeCouponTimes(value.records);signature=key;}
    const now=Date.now();for(const item of analysis.valid)item.stage=now<item.start?'尚未开始':now>item.end?'已结束':'有效期内';analysis.upcomingCount=analysis.valid.filter(item=>item.stage==='尚未开始').length;
    summary.textContent=`${value.records.length} 张已读取券 · ${analysis.valid.length} 张固定有效期（已比较） · ${analysis.relative.length} 张领券后有效 · ${analysis.overlapCount} 组重叠 · ${analysis.boundaryCount} 组交界 · ${analysis.upcomingCount} 张尚未开始 · ${analysis.unpublishedCount} 张明确未发布 · ${analysis.pending.length} 张时间待确认`;
    scope.textContent='本次已读取列表中的全部券参与核查，不排除未发布券。尚未读取的券未参与比较；发布状态缺失时不会根据时间猜测。';render();
  }};
}
