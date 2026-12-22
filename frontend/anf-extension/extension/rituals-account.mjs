// Runs in the isolated world of the merchant's own account page. The adjacent
// open-platform account has the same ID format and is never an identity source.
export function readAccountPage(){
  if(location.href!=='https://store.weixin.qq.com/shop/setting/home')return {error:'LOGIN'};
  const visible=el=>{
    if(!el?.getClientRects().length)return false;
    if(el.checkVisibility&&!el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return false;
    for(let node=el;node;node=node.parentElement||node.getRootNode()?.host){
      if(node.nodeType!==undefined&&node.nodeType!==1)continue;
      const style=getComputedStyle(node);
      if(style.display==='none'||style.visibility==='hidden'||style.opacity==='0')return false;
    }
    return true;
  };
  const readable=cell=>visible(cell)&&![...cell.querySelectorAll('*')].some(el=>el.innerText?.trim()&&!visible(el));
  // Keep text split by inline formatting together within one notice. Do not
  // combine separate sections, hidden text or button labels into a warning.
  const inline=/^(SPAN|B|STRONG|I|EM|U|A|FONT|SMALL|MARK)$/;
  const notice=el=>{
    if(!el.childElementCount)return el.innerText??'';
    return [...el.childNodes].map(node=>{
      if(node.nodeType===3)return node.textContent;
      if(node.nodeType!==1||!inline.test(node.tagName))return '\n';
      return visible(node)?notice(node):'';
    }).join('');
  };
  const fields=new Map(),roots=[document];
  for(const root of roots){
    for(const el of root.querySelectorAll('*')){
      if(el.shadowRoot)roots.push(el.shadowRoot);
      const message=notice(el).trim();
      if(!message)continue;
      if(/操作频繁|请求频繁|访问频繁|稍后再试/.test(message)&&visible(el))return {error:'LIMIT'};
      if(/无权限|没有权限|拒绝访问|禁止访问|访问受限|安全验证/.test(message)&&visible(el))return {error:'ACCESS'};
      if(/扫码登录|请先登录|重新登录|登录已失效/.test(message)&&visible(el))return {error:'LOGIN'};
    }
    for(const row of root.querySelectorAll('tr')){
      const [label,cell]=row.cells;
      const key=label?.innerText?.trim();
      if(key!=='微信小店ID'&&key!=='店铺名称')continue;
      if(!visible(row)||!readable(label)||!readable(cell))continue;
      if(fields.has(key))return {error:'SHOP'};
      fields.set(key,cell.innerText.trim());
    }
  }
  const id=fields.get('微信小店ID'),name=fields.get('店铺名称');
  if(!id||!name)return {pending:true};
  if(!/^wx[a-f0-9]{16}$/.test(id)||name.length>1000)return {error:'SHOP'};
  return {data:{shop:[{id,name}]}};
}

const url='https://store.weixin.qq.com/shop/setting/home';

// Only manage a tab created by this run. Once the user takes it over, leave it alone.
export function accountReader(browser,product){
  const {tabs,scripting}=browser;
  let owned,firstDocument,productChanged=false;
  async function sameWindow(){
    const tab=await tabs.get(product.id);
    return !productChanged&&tab.id===product.id&&tab.windowId===product.windowId&&tab.incognito===product.incognito&&
      tab.status==='complete'&&!tab.pendingUrl&&/^https:\/\/store\.weixin\.qq\.com\/shop\/goods\/list(?:[?#]|$)/.test(tab.url);
  }
  async function pinned(documentId){
    try{
      if(!documentId||!await sameWindow())return false;
      const frames=await scripting.executeScript({target:{tabId:product.id,documentIds:[documentId]},
        world:'ISOLATED',func:()=>/^https:\/\/store\.weixin\.qq\.com\/shop\/goods\/list(?:[?#]|$)/.test(location.href)});
      const frame=frames?.[0];
      return !productChanged&&frames?.length===1&&frame?.frameId===0&&frame.documentId===documentId&&frame.result===true;
    }catch{return false;}
  }
  const untouched=tab=>tab&&owned&&!owned.taken&&tab.id===owned.id&&!tab.active&&!tab.pinned&&
    tab.windowId===product.windowId&&tab.incognito===product.incognito&&
    (!tab.pendingUrl||tab.pendingUrl===url);
  function activated({tabId}){
    if(owned?.id===tabId)owned.taken=true;
  }
  function navigated(id,change){
    if(id===product.id&&(change.url||change.status==='loading'))productChanged=true;
    if(owned?.id===id&&owned.documentId&&(change.url||change.status==='loading'))owned.taken=true;
  }
  async function close(){
    if(!owned)return;
    try{
      const tab=await tabs.get(owned.id);
      if(untouched(tab)&&tab.url===url&&!tab.pendingUrl){
        await tabs.remove(tab.id);
      }
    }catch{
      // A closed tab is already gone. An unknown tab must never be closed by another means.
    }finally{
      tabs.onActivated.removeListener(activated);
      tabs.onUpdated.removeListener(navigated);
      owned=undefined;
    }
  }
  async function read(fresh,permit){
    const paused={error:'SHOP'};
    if(fresh){
      if(owned){
        const previous=await read(false,permit);
        if(!previous.data)return previous;
        await close();
      }
      await permit();
      if(!await sameWindow())return paused;
      const tab=await tabs.create({windowId:product.windowId,url,active:false});
      if(!Number.isInteger(tab?.id)||tab.id===product.id)return paused;
      owned={id:tab.id,taken:Boolean(tab.active)};
      tabs.onActivated.addListener(activated);
      tabs.onUpdated.addListener(navigated);
    }
    if(!owned)return paused;
    const until=Date.now()+15000;
    for(let attempt=0;attempt<76&&Date.now()<until;attempt++){
      await permit();
      const tab=await tabs.get(owned.id);
      if(!untouched(tab))return paused;
      if(tab.status==='complete'&&!tab.pendingUrl&&tab.url!=='about:blank'){
        if(tab.url!==url)return {error:'LOGIN'};
        const target={tabId:owned.id,...(owned.documentId?{documentIds:[owned.documentId]}:{frameIds:[0]})};
        const frames=await scripting.executeScript({target,world:'ISOLATED',func:readAccountPage});
        const frame=frames?.[0];
        if(frames?.length!==1||frame?.frameId!==0||!frame.documentId||!frame.result||
          owned.documentId&&owned.documentId!==frame.documentId)return paused;
        if(['LIMIT','ACCESS'].includes(frame.result.error))return frame.result;
        owned.documentId=frame.documentId;
        if(fresh&&frame.documentId===firstDocument)return paused;
        const current=await tabs.get(owned.id);
        if(!await sameWindow()||!untouched(current)||current.url!==url||current.pendingUrl||current.status!=='complete')return paused;
        if(frame.result.error)return frame.result;
        if(!frame.result.pending){
          const {shop}=frame.result.data??{};
          if(!Array.isArray(shop)||shop.length!==1)return paused;
          if(owned.shop&&(owned.shop.id!==shop[0].id||owned.shop.name!==shop[0].name))return paused;
          owned.shop=shop[0];
          firstDocument??=frame.documentId;
          return frame.result;
        }
      }
      if(!fresh||owned.shop)return paused;
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    return paused;
  }
  return {read,close,pinned};
}
