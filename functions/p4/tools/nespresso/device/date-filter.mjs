import {validateDateRange} from './date-range.mjs';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function assertDateRange(frame,range){
  const values=await frame.locator('#signTime:visible input').evaluateAll(es=>es.map(e=>e.value));
  if(values.length!==2||values[0]!==range.start||values[1]!==range.end)throw Error('后台报名时间与任务范围不一致，未继续查询');
}
export function markCalendarDate(popup,date){
  popup.querySelectorAll('[data-nestle-calendar-date]').forEach(e=>e.removeAttribute('data-nestle-calendar-date'));
  const shown=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  const format=value=>{
    const match=String(value||'').match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/);
    return match?`${match[1]}-${match[2].padStart(2,'0')}-${match[3].padStart(2,'0')}`:'';
  };
  const cells=new Set();
  for(const element of popup.querySelectorAll('[title],[data-date],[aria-label]')){
    if(!['title','data-date','aria-label'].some(key=>format(element.getAttribute(key))===date))continue;
    const cell=element.closest('td,[role="gridcell"],.next-calendar-cell,.next-calendar-date-cell')||element;
    if(!shown(cell)||cell.getAttribute('aria-disabled')==='true'||cell.hasAttribute('disabled'))continue;
    if(/disabled|other-month|prev-month|next-month/.test(String(cell.className)))continue;
    cells.add(cell);
  }
  if(!cells.size){
    const [year,month,day]=date.split('-').map(Number);
    const names=['一','二','三','四','五','六','七','八','九','十','十一','十二'];
    const english=['January','February','March','April','May','June','July','August','September','October','November','December'];
    for(const cell of popup.querySelectorAll('td,[role="gridcell"]')){
      if(!shown(cell)||(cell.innerText||'').trim()!==String(day)||/disabled|other-month|prev-month|next-month/.test(String(cell.className))||cell.getAttribute('aria-disabled')==='true')continue;
      const panel=cell.closest('.next-calendar,.next-calendar2');if(!panel)continue;
      const header=panel.querySelector('[class*="calendar-header"]');if(!header)continue;
      const caption=(header.innerText||'').replace(/\s/g,'');
      const seenYear=caption.match(/(?:19|20)\d{2}/)?.[0];
      const seenMonth=caption.match(/十一月|十二月|十月|九月|八月|七月|六月|五月|四月|三月|二月|一月|\d{1,2}月|January|February|March|April|May|June|July|August|September|October|November|December/)?.[0];
      if(seenYear!==String(year)||![names[month-1]+'月',month+'月',english[month-1]].includes(seenMonth))continue;
      cells.add(cell);
    }
  }
  if(cells.size!==1)return false;
  [...cells][0].setAttribute('data-nestle-calendar-date',date);return true;
}
async function popupValues(popup){
  const start=await popup.locator('.next-range-picker-panel-input-start-date input').evaluate(e=>e.value);
  const end=await popup.locator('.next-range-picker-panel-input-end-date input').evaluate(e=>e.value);
  return [start,end];
}
async function chooseDay(popup,date){
  if(!await popup.evaluate(markCalendarDate,date))throw Error(`日历中未能唯一定位 ${date}，未输入或猜选其他日期`);
  await popup.locator(`[data-nestle-calendar-date="${date}"]`).click();
}
export async function setDateRange(frame,range){
  range=validateDateRange(range);
  try{await assertDateRange(frame,range);return;}catch{}
  const picker=frame.locator('#signTime:visible');
  if(await picker.count()!==1)throw Error('无法唯一识别报名时间筛选器');
  const popup=frame.locator('.next-range-picker-body:visible');
  if(!await popup.count())await picker.locator('input').first().click({timeout:5000});
  await popup.waitFor({state:'visible',timeout:5000});
  let values=await popupValues(popup);
  for(let attempt=0;attempt<2;attempt++){
    await chooseDay(popup,range.start);
    const startUntil=Date.now()+2500;
    do{
      values=await popupValues(popup);
      if(values[0]===range.start)break;
      await pause(100);
    }while(Date.now()<startUntil);
    if(values[0]!==range.start)throw Error('日历未确认开始日期，未继续选择结束日期');
    if(values[1]!==range.end){
      await chooseDay(popup,range.end);
      const endUntil=Date.now()+2500;
      do{
        values=await popupValues(popup);
        if(values[0]===range.start&&values[1]===range.end)break;
        await pause(100);
      }while(Date.now()<endUntil);
    }
    if(values[0]===range.start&&values[1]===range.end)break;
    // The picker can treat the end click as a new start. Reselect the range once.
    if(values[0]!==range.end||values[1]||range.start===range.end)break;
  }
  if(values?.[0]!==range.start||values?.[1]!==range.end)throw Error(`报名日期未匹配：实际 ${values?.join(' 至 ')}，未点击确定`);
  await popup.getByRole('button',{name:'确定',exact:true}).click({timeout:5000});
  await assertDateRange(frame,range);
}
