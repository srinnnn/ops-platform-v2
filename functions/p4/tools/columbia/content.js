// Read-only DOM adapter. No save, publish, clear-products, delete or submit actions.
(()=>{
  const revision='coupon-id-query-wait-20261027-v5';
  if(globalThis.__brandReview?.revision===revision)return;
  const visible=e=>!!e?.getClientRects().length&&e.getBoundingClientRect().height>0&&getComputedStyle(e).visibility!=='hidden';
  const list=(selector,root=document)=>[...root.querySelectorAll(selector)].filter(visible);
  const compact=s=>String(s??'').replace(/\s+/gu,'');
  const one=(items,label)=>{if(items.length!==1)throw new Error(label+'未唯一定位（'+items.length+'处）');return items[0];};
  const exact=(selector,text,root=document)=>one(list(selector,root).filter(e=>e.innerText.trim()===text),text);
  const click=e=>{e.scrollIntoView({block:'center'});e.click();};
  const wait=async(fn,label)=>{
    const until=Date.now()+25000;let last='';
    do{try{const result=fn();if(result)return result;}catch(e){last=e.message;}
      await new Promise(r=>setTimeout(r,150));
    }while(Date.now()<until);
    throw new Error(label+'未就绪'+(last?'：'+last:''));
  };
  function input(e,value){
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    setter.call(e,value);e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));
  }
  function table(required){
    const found=list('table').map(element=>({element,headers:[...element.querySelectorAll(':scope > thead > tr > th')].map(e=>compact(e.textContent))}))
      .filter(t=>required.every(h=>t.headers.includes(h)));
    const result=one(found,'业务表格');
    if(required.some(h=>result.headers.filter(x=>x===h).length!==1))throw new Error('必需表头重复');
    return result;
  }
  function rows(required){
    const t=table(required);const output=[];
    for(const row of t.element.querySelectorAll(':scope > tbody > tr')){
      if(!visible(row)||row.getAttribute('aria-hidden')==='true')continue;
      const cells=[...row.querySelectorAll(':scope > td')].map(e=>e.innerText);
      if(cells.length===1&&/暂无数据|暂无商品/.test(cells[0]))continue;
      if(!cells.some(x=>x.trim()))continue;
      if(cells.length!==t.headers.length)throw new Error('列表行列数不一致');
      output.push({id:row.getAttribute('data-row-key')||'',...Object.fromEntries(t.headers.map((h,i)=>[h,cells[i]]))});
    }
    return output;
  }
  function total(){
    const counts=[...new Set([...document.body.innerText.matchAll(/共\s*(\d+)\s*条/gu)].map(m=>Number(m[1])))];
    return one(counts,'列表总数');
  }
  function pager(root=document,required=true){
    const controls=list('ul.klein-pagination',root);
    if(!controls.length&&!required)return null;
    const element=one(controls,'分页控件');
    const currents=list('li[class*="item-active"]',element).map(e=>e.innerText.trim());
    const current=Number(one(currents,'当前页码'));
    const numbers=list('li[title]',element).map(e=>e.title).filter(x=>/^\d+$/.test(x)).map(Number);
    const next=one(list('li[title="下一页"]',element),'下一页');
    if(!current||!numbers.length)throw new Error('分页状态不明确');
    return {element,current,maximum:Math.max(...numbers),disabled:next.getAttribute('aria-disabled')==='true'||next.className.includes('pagination-disabled')||!!next.querySelector('button:disabled'),next};
  }
  const pageInfo=p=>p?{current:p.current,maximum:p.maximum,disabled:p.disabled}:null;
  function scope(){
    const labels=list('.klein-form-item label').filter(e=>e.innerText.trim()==='适用商品');
    const field=one([...new Set(labels.map(e=>e.closest('.klein-form-item')))],'适用商品区域');
    const selected=list('label.klein-radio-wrapper',field).filter(e=>e.querySelector('input[type=radio]')?.checked).map(e=>e.innerText.trim());
    const mode=one(selected,'适用商品选中值');
    if(!['全部商品','指定商品'].includes(mode))throw new Error('未知商品适用范围');
    return {field,mode};
  }
  function couponList(name,id=''){
    if(list('.klein-spin-spinning,[aria-busy="true"]').length)return false;
    const values=rows(['优惠券名称','优惠券ID','操作']);const count=total();
    if(!count||!values.length||values.some(r=>name&&!r['优惠券名称'].includes(name)))return false;
    if(values.some(r=>!/^\d+$/.test(r.id)||r['优惠券ID'].trim()!==r.id))throw new Error('优惠券ID与行标识不一致');
    const pagination=pageInfo(pager(document,false));
    // An asynchronous query may leave the previous table and pager visible.
    // Fixed-ID queries must settle on that ID and the filtered single-page
    // count/pager before the collector can act on the snapshot.
    if(id&&(values.some(r=>r.id!==id)||count!==values.length||pagination&&(pagination.current!==1||pagination.maximum!==1||!pagination.disabled)))return false;
    return {rows:values,total:count,pager:pagination,url:location.href};
  }
  function productPage(){
    const {field,mode}=scope();
    if(mode==='全部商品')return {mode,rows:[],pager:null};
    const values=rows(['已选商品','价格']);if(!values.length)return false;
    if(values.some(r=>!/^\d+$/.test(r.id)))throw new Error('商品ID缺失或无效');
    return {mode,rows:values.map(r=>({id:r.id,name:r['已选商品'].trim()})),pager:pageInfo(pager(field))};
  }
  function webList(){
    const values=rows(['任务名称','状态','操作']);const count=total();
    if(values.some(r=>r['状态'].trim()!=='生效中'))return false;
    const names=values.map(r=>r['任务名称'].trim());
    if(names.some(n=>!n)||names.length>count||count&&!names.length)return false;
    const next=one(list('li[title="下一页"]'),'任务下一页');
    return {names,total:count,disabled:!!next.querySelector('button:disabled')||next.getAttribute('aria-disabled')==='true'};
  }
  function tryOpenCoupon(args){
    const t=table(['优惠券名称','优惠券ID','操作']);
    const mainRows=[...t.element.querySelectorAll(':scope > tbody > tr')].filter(r=>visible(r)&&r.getAttribute('data-row-key')===args.id);
    if(!mainRows.length)return false;
    const row=one(mainRows,'目标优惠券数据行');
    const cells=[...row.querySelectorAll(':scope > td')];
    const name=cells[t.headers.indexOf('优惠券名称')]?.innerText.trim();
    const id=cells[t.headers.indexOf('优惠券ID')]?.innerText.trim();
    if(id!==args.id||!args.name||name!==args.name)throw new Error('优惠券名称或ID变化，未打开编辑页');
    // Fixed operation columns can live in a cloned table. Only join rows by the
    // already-verified ID inside the same Klein table, never by visual position.
    const wrapper=t.element.closest('.klein-table-wrapper')||t.element.closest('.klein-table');
    const copies=wrapper?list('tr[data-row-key]',wrapper).filter(r=>r.getAttribute('data-row-key')===args.id):[row];
    const targets=[];
    for(const copy of copies){
      // Match the validated row's exact text, as the working desktop PW adapter
      // does. Fixed-column body clones may have NO thead; do not require one or
      // infer the operation cell from a cloned table's column offset.
      const matches=list('*',copy).filter(e=>e.innerText?.trim()==='编辑');
      targets.push(...matches.filter(e=>!matches.some(child=>child!==e&&e.contains(child)))
        .filter(e=>!e.closest(':disabled,[aria-disabled="true"]')));
    }
    if(targets.length!==1){
      const error=new Error('优惠券“'+args.name+'”（'+args.id+'）的编辑入口未唯一定位（'+targets.length+'处）；页面定位诊断已记录在本次日志');
      const safeMarkup=copy=>{
        const clone=copy.cloneNode(true);
        clone.querySelectorAll('script,style,input,textarea,select,img,svg').forEach(e=>e.remove());
        for(const node of [clone,...clone.querySelectorAll('*')])for(const attr of [...node.attributes]){
          if(!['class','role','data-row-key','colspan','rowspan','aria-hidden'].includes(attr.name))node.removeAttribute(attr.name);
        }
        return clone.outerHTML.slice(0,16000);
      };
      error.diagnostic={adapter_revision:revision,stage:'优惠券编辑入口',target:{id:args.id,name:args.name},url:location.origin+location.pathname,
        main_headers:t.headers,wrapper:wrapper?{tag:wrapper.tagName,class:wrapper.className}:null,matched_rows:copies.length,matched_actions:targets.length,
        rows:copies.map(copy=>({tag:copy.tagName,class:copy.className,id:copy.getAttribute('data-row-key'),text:copy.innerText.slice(0,2000),html:safeMarkup(copy)}))};
      throw error;
    }
    click(targets[0]);return true;
  }
  async function openCoupon(args){
    const started=Date.now(),timeout=25000;
    while(true){
      try{return tryOpenCoupon(args);}catch(error){
        // Unlike PW locator.click(), executeScript does not automatically wait
        // for asynchronously rendered operation buttons. Re-query and validate
        // the name/ID on EVERY retry; never click a stale row or pick the first
        // of multiple actions. Only a not-yet-available action is retryable.
        if(error.diagnostic?.matched_actions!==0)throw error;
        if(Date.now()-started>=timeout){
          error.diagnostic.waited_ms=Date.now()-started;
          error.diagnostic.wait_limit_ms=timeout;
          error.message='已等待25秒，优惠券“'+args.name+'”（'+args.id+'）的编辑入口仍未就绪；页面定位诊断已记录在本次日志';
          throw error;
        }
        await new Promise(resolve=>setTimeout(resolve,150));
      }
    }
  }
  async function call(action,args={}){
    if(location.protocol!=='https:'||location.hostname!=='master.weimob.com')throw new Error('只允许读取微盟后台页面');
    switch(action){
      case 'link':
        if(!['CRM','优惠券','导购','客户运营'].includes(args.name))throw new Error('不允许的导航动作');
        click(await wait(()=>exact('a,[role=link]',args.name),'导航链接'));return true;
      case 'coupon.query':{
        await wait(()=>table(['优惠券名称','优惠券ID','操作']),'优惠券表格');
        const inputs=list('input[placeholder="请输入"]');if(inputs.length!==3)throw new Error('优惠券查询字段变化');
        if(args.id){input(inputs[0],'');input(inputs[2],args.id);}else input(inputs[0],args.name);
        click(exact('button','查询'));return await wait(()=>couponList(args.id?'':args.name,args.id||''),args.id?'优惠券ID '+args.id+' 的查询结果':'优惠券查询结果');
      }
      case 'coupon.list':return await wait(()=>couponList(args.name||''),'优惠券列表');
      case 'coupon.list-next':{
        const p=pager();if(p.disabled)throw new Error('优惠券列表已到末页');click(p.next);return true;
      }
      case 'coupon.open':{
        return openCoupon(args);
      }
      case 'coupon.ready':
        await wait(()=>{const fields=list('#Form_name');return fields.length===1&&fields[0].value===args.name;},'编辑页券名称');
        if(![...new URL(location.href).searchParams.values()].includes(args.id))throw new Error('编辑页优惠券ID未验证');
        return {url:location.href};
      case 'coupon.products':return await wait(productPage,'指定商品页');
      case 'coupon.next':{
        const {field}=scope();const p=pager(field);if(p.disabled)throw new Error('商品已到末页');click(p.next);return true;
      }
      case 'coupon.rules':{
        const field=await wait(()=>one(list('textarea#Form_explain'),'使用规则文本框'),'更多设置');
        field.scrollIntoView({block:'center'});return field.value;
      }
      case 'web.active':{
        const tab=await wait(()=>exact('[role=tab]','生效中'),'生效中筛选');click(tab);
        await wait(()=>exact('[role=tab]','生效中').getAttribute('aria-selected')==='true','生效中选中状态');return true;
      }
      case 'web.list':return await wait(webList,'生效中任务列表');
      case 'web.next':{
        const next=one(list('li[title="下一页"]'),'任务下一页');if(next.querySelector('button:disabled'))throw new Error('任务列表已到末页');click(next);return true;
      }
      case 'web.query':{
        const search=await wait(()=>one(list('input').filter(e=>e.getAttribute('aria-label')==='输入任务名称'||e.getAttribute('placeholder')==='输入任务名称'),'任务名称查询框'),'任务名称查询框');
        input(search,args.name);click(exact('button','查询'));
        await wait(()=>{const t=table(['任务名称','状态','操作']);const i=t.headers.indexOf('任务名称');
          return [...t.element.querySelectorAll(':scope > tbody > tr')].some(r=>r.querySelectorAll(':scope > td')[i]?.innerText.trim()===args.name);},'查询任务');return true;
      }
      case 'web.open':{
        const t=table(['任务名称','状态','操作']);const i=t.headers.indexOf('任务名称');
        const row=one([...t.element.querySelectorAll(':scope > tbody > tr')].filter(r=>visible(r)&&r.querySelectorAll(':scope > td')[i]?.innerText.trim()===args.name),'任务详情行');
        click(exact('a,[role=link]','详情',row));return true;
      }
      case 'web.detail':{
        await wait(()=>list('#klein-form_title').length===1&&list('#klein-form_title')[0].value===args.name,'任务详情名称');
        const url=new URL(location.href);if(url.searchParams.get('preview')!=='true')throw new Error('任务详情不是只读预览');
        const editor=await wait(()=>{const e=one(list('#klein-form_chatMsg [contenteditable]'),'话术正文');return e.innerText.trim()?e:false;},'参考话术正文');
        if(editor.querySelector('img,svg,video,audio,[contenteditable="false"]'))throw new Error('话术含非纯文字元素，不能自动核对');
        const get=placeholder=>one(list('#klein-form_taskTime input[placeholder="'+placeholder+'"]'),'派发日期').value;
        await wait(()=>get('开始时间').trim()&&get('结束时间').trim(),'派发起止日期');
        const id=url.searchParams.get('id');if(!id)throw new Error('任务ID缺失');
        return {id,name:args.name,status:'生效中',speech:editor.innerText,start:get('开始时间'),end:get('结束时间'),url:location.href};
      }
      default:throw new Error('不允许的网页操作');
    }
  }
  globalThis.__brandReview={version:'2.0.1',revision,call};
})();
