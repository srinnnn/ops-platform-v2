import {inspectWeisasPrices} from './weisas-price.mjs';
import {channels, permission, inspectCurrent, suggestChannel} from './merchant-access.mjs';
import {bapeSite} from './bape-page.mjs';
const get = id => document.getElementById(id);
const select = get('channel'), inspect = get('inspect'), forget = get('forget'), feedback = get('feedback');
const preview=get('preview'), stop=get('stop-preview');
let storeName, controller, listPreview, previewBrowser;

function showBapePermission(main){
  document.title='员工数字工作站 · 智慧商城授权';
  const title=get('title'),detail=get('detail');
  title.textContent='允许访问智慧商城？';
  detail.textContent='用于核对 BAPE 店铺 22 的商品和规格。授权后仍需在中台确认导出，不会修改价格。';
  inspect.textContent='允许访问智慧商城';
  main.replaceChildren(title,detail,inspect,feedback);
  document.querySelector('dialog').remove();
  const {signal}=session;
  chrome.permissions.contains(bapeSite).then(granted=>{
    if(!granted||signal.aborted||inspect.disabled)return;
    title.textContent='允许本机连接中台？';
    detail.textContent='已授权访问智慧商城。BAPE 店铺 22 的商品和规格仍需本人在中台确认导出。';
    inspect.textContent='确认连接中台';
  }).catch(()=>{ /* The click below will request and verify the actual grant. */ });
  chrome.runtime.onMessage.addListener((message,sender)=>{
    if(sender.id!==chrome.runtime.id||sender.tab||message?.kind!=='workstation-device-changed')return;
    session.abort();
    inspect.hidden=true;
    feedback.textContent='使用人已变更，请返回中台重新核对。';
  });
  window.addEventListener('pagehide',()=>session.abort(),{once:true});
  inspect.onclick=async()=>{
    if(inspect.disabled||signal.aborted)return;
    inspect.disabled=true;
    feedback.textContent='请在浏览器中确认授权。';
    try{
      const granted=await chrome.permissions.request(bapeSite);
      if(!granted||!await chrome.permissions.contains(bapeSite))throw Error();
    }catch{
      if(signal.aborted)return;
      feedback.textContent='未获得访问权限。需要核价时，请重新授权。';
      inspect.disabled=false;
      return;
    }
    if(signal.aborted)return;
    inspect.hidden=true;
    feedback.textContent='已授权，正在连接中台。';
    let timer,reply;
    try{
      reply=await Promise.race([
        chrome.runtime.sendMessage({kind:'bape-connect'}),
        new Promise(resolve=>{timer=window.setTimeout(resolve,8000);})
      ]);
    }catch{ /* The original request may still be pending. */ }
    finally{window.clearTimeout(timer);}
    if(signal.aborted)return;
    title.textContent='已授权访问智慧商城';
    detail.textContent='';
    feedback.textContent=reply?.ok===true
      ? '请返回中台继续核价。如需确认连接，请按中台提示操作。'
      : '连接结果待确认，请返回中台核对原申请，无需重复授权。';
  };
}

// The options tab occupies its own window's active slot. Only consider active
// pages in other normal windows and keep the inspected tab pinned for preview.
async function merchantTabs(sites) {
  const [options,tabs] = await Promise.all([
    chrome.tabs.getCurrent(), chrome.tabs.query({active:true,windowType:'normal'})
  ]);
  if (!Number.isInteger(options?.windowId)) return [];
  const matches = tabs.filter(tab => tab.active && Number.isInteger(tab.windowId) &&
    tab.windowId !== options.windowId && sites.some(site => tab.url?.startsWith(site.origin+'/')));
  if (matches.length !== 1 || (await chrome.windows.get(matches[0].windowId)).state === 'minimized') return [];
  return matches;
}
function merchantBrowser(channel, signal) {
  let target;
  async function query() {
    const matches = await merchantTabs([channel]);
    if (signal.aborted || matches.length !== 1) return [];
    const [tab] = matches;
    if (tab.discarded || tab.pendingUrl || tab.status !== 'complete' || !Number.isInteger(tab.id)) return [];
    target ??= tab;
    if (tab.id !== target.id || tab.windowId !== target.windowId || tab.url !== target.url) return [];
    // The registered label is "brand platform". The page alone cannot verify login.
    get('merchant').dataset.activePlatform = channel.label.split(' ')[1];
    return matches;
  }
  return {permissions:chrome.permissions, scripting:chrome.scripting, tabs:{query}};
}
let session=new AbortController();
function clearMerchant() {
  session.abort();
  session=new AbortController();
  controller?.abort();
  delete get('merchant').dataset.activePlatform;
  controller=storeName=listPreview=previewBrowser=undefined;
  select.selectedIndex=-1;
  inspect.disabled=true;
  forget.disabled=select.disabled=false;
  preview.hidden=stop.hidden=forget.hidden=true;
  feedback.textContent='';
  inspect.textContent='检查商家页';
  get('domain').textContent='请先选择商家页面对应的业务，再授权检查。';
}
async function suggestMerchant(){
  if (!get('merchant').open || select.selectedIndex!==-1) return;
  const {signal}=session;
  try {
    const channel=suggestChannel(await merchantTabs(channels));
    if (!channel || !await chrome.permissions.contains(permission(channel)) ||
        signal.aborted || !get('merchant').open || select.selectedIndex!==-1) return;
    select.selectedIndex=channels.indexOf(channel);
    await refresh();
  } catch { /* Manual selection remains available without site access. */ }
}
const selection = () => channels[select.selectedIndex];

const pricesEnabled = channel => channel.host === 'weisas-admin.baozun.com' &&
  ['bape','aape','rituals'].includes(channel.brand);

async function refresh() {
  const {signal}=session;
  const channel = selection();
  inspect.disabled=!channel;
  if(!channel)return;
  const scope = ({
    'innoadmin.innourl.cn':'核对常规促销列表或优惠券页面的商家身份',
    'master.weimob.com':'核对本页优惠券、指定商品、任务列表或只读详情',
    'qn.taobao.com':'核对当前店铺和本页商品券',
    'oms4.baozun.com':'检查店铺和页面可见的促销单号',
    'store.weixin.qq.com':'检查是否打开微信小店商品列表'
  })[channel.host] ?? (channel.brand==='nespresso'?'核对本页直播报名商品或规格闪降价':
    channel.brand==='bape'?'核价请直接在中台开始。这里只提供销售价预览':'检查商家页面和店铺标识');
  get('domain').textContent = scope+'，不提交任务。网站权限适用于 '+channel.host+'。';
  preview.hidden=!listPreview && (!storeName || !pricesEnabled(channel));
  preview.textContent=listPreview?'逐页预览当前列表':'只读预览销售价';
  forget.hidden = true;
  const authorized = await chrome.permissions.contains(permission(channel));
  if (signal.aborted || selection() !== channel) return;
  forget.hidden = !authorized;
  if(!authorized)preview.hidden=true;
  inspect.textContent = authorized ? '检查商家页' : '授权并检查商家页';
}
select.onchange = () => {storeName=listPreview=previewBrowser=undefined;feedback.textContent = ''; void refresh();};

async function perform(revoke) {
  const {signal}=session;
  const channel = selection();
  if(!channel)return;
  inspect.disabled = forget.disabled = select.disabled = true;
  feedback.textContent = '';
  try {
    storeName=listPreview=previewBrowser=undefined;
    preview.hidden=true;
    if (revoke) {
      const origins = permission(channel).origins;
      await chrome.permissions.remove({origins});
      const remains=await chrome.permissions.contains({origins});
      if (signal.aborted) return;
      feedback.textContent = remains
        ? '权限仍有效，请在 Chrome 中核对。' : '已撤销此网站权限，同网站其他品牌也需重新授权。';
    } else {
      let offered;
      const browser = merchantBrowser(channel, signal);
      const result = await inspectCurrent(browser, channel, signal, read=>{offered=read;});
      if (signal.aborted || channel!==selection()) return;
      if (result.status==='preview') listPreview=offered;
      const summaries = {
        'web-tasks':'本页有 '+result.count+' 项生效中的任务，列表共 '+result.total+' 项。店铺和任务详情尚未核实。',
        'web-detail':'本页有任务名称、起止时间和纯文字话术。尚未与店铺和品牌排期核对。',
        'coupon-products':'本页有 '+result.count+' 件指定商品，列表共 '+result.total+' 件。店铺和券规则尚未核实。',
        'seller-coupons':'本页读到 '+result.count+' 张商品券，列表共 '+result.total+' 张。尚未核对原任务，券和库存仍需人工确认。',
        'oms-references':'本页可见 '+result.count+' 个促销单号。尚未核实加赠条件和赠品明细。',
        'live-entries':'本页读到 '+result.count+' 条直播商品报名记录。尚未核全报名范围和规格价格。',
        'flash-prices':'本页读到 '+result.count+' 个规格的闪降活动价，'+result.low+' 至 '+result.high+' 元。尚未核全报名范围。'
      };
      const missing = ({
        columbia:'请打开微盟优惠券、指定商品或生效中的任务列表，等分页加载后再检查。',
        biore:channel.host==='qn.taobao.com'?'请在商品券列表按商品编号查询，等结果加载后再检查。':'请打开订单加赠页面，等促销单号加载后再检查。',
        nespresso:'请打开淘宝直播报名列表或选中商品的规格价格表，再检查商家页。'
      })[channel.brand];
      const messages = {
        preview:summaries[result.kind] ? summaries[result.kind]+(channel.brand==='nespresso'?' 店铺尚未与任务核对。':'')+' 仅供预览，未上传。' :
          '本页已核对 '+result.count+' 张优惠券的名称与编号，列表共 '+result.total+' 张。尚未核实店铺，未上传。',
        incomplete:'暂时无法核全当前页。'+(missing??'请确认店铺和页面已加载，再检查。'),
        denied:'未授权，未读取页面。',
        changed:'页面或授权已变更，请在原页面重新检查。',
        wrong:'请在另一个窗口登录对应店铺，确保只有一个窗口在前台显示该网站，再重新检查。',
        page:channel.brand==='rapido' ? '已核对商家身份。复查常规促销时，请保留一个常规促销活动列表页，再回到中台。' : channel.host==='store.weixin.qq.com' ?
          '已打开微信小店商品列表。尚无法核实当前店铺、已上架规格和售价，未提交核价。':'已找到业务页面，尚不能确认当前店铺。',
        identified:'当前页显示的店铺为 '+result.identity+'。尚未与任务核对。'
      };
      if(result.status==='identified'&&pricesEnabled(channel)) {
        storeName=result.identity;
        previewBrowser=browser;
      }
      const next = storeName && channel.brand==='bape' ? ' 核价请回中台逐单确认导出，无需预览销售价。' : '';
      const hint=listPreview?' 逐页预览会翻到末页，请保持选项页打开。':
        storeName?' 如需预览，请从销售价第一页开始，清空筛选。插件会翻到末页，不提交结果。':'';
      feedback.textContent = messages[result.status]+next+hint;
    }
  } catch {
    if (!signal.aborted) feedback.textContent = '无法核实当前页，请检查网站权限、登录和页面加载状态。';
  } finally {
    if (!signal.aborted) {
      delete get('merchant').dataset.activePlatform;
      inspect.disabled = forget.disabled = select.disabled = false;
      await refresh();
    }
  }
}
forget.onclick = () => perform(true);

stop.onclick=()=>controller?.abort();
preview.onclick=async()=>{
  if(controller || !selection() || (!listPreview && (!storeName || !pricesEnabled(selection()))))return;
  const {brand}=selection(), readList=listPreview;
  const run=controller=new AbortController();
  preview.hidden=inspect.disabled=forget.disabled=select.disabled=true;
  stop.hidden=false;
  feedback.textContent=readList?'正在逐页读取当前列表，请保持页面和选项页打开。':'正在逐页核对销售价，请保持当前店铺和窗口打开。';
  try {
    if (readList) {
      const {kind,count,pages}=await readList(run.signal);
      run.signal.throwIfAborted();
      const info={
        'seller-coupons':count+' 张商品券。尚未核对原任务，券和库存仍需人工确认。',
        'coupon':count+' 张优惠券。尚未核实店铺和券规则。',
        'coupon-products':count+' 件指定商品。尚未核实店铺和券规则。',
        'web-tasks':count+' 项生效中的任务。尚未核实店铺和任务详情。'
      };
      feedback.textContent='已读取当前列表 '+pages+' 页，共 '+info[kind]+'仅供预览，未上传。';
      return;
    }
    const result=await inspectWeisasPrices({browser:previewBrowser,brand,storeName,signal:run.signal});
    run.signal.throwIfAborted();
    const prices=result.records.map(({sale_price})=>{
      const [whole,fraction='']=sale_price.split('.');
      return BigInt(whole+fraction.padEnd(2,'0'));
    });
    if(!prices.length||prices.length!==result.total||result.store_name!==storeName)throw Error();
    const [low,high]=prices.reduce(([a,b],p)=>[p<a?p:a,p>b?p:b],[prices[0],prices[0]]);
    const yuan=n=>String(n/100n)+'.'+String(n%100n).padStart(2,'0');
    feedback.textContent=storeName+' · 已读取 '+prices.length+' 条销售价，范围 '+yuan(low)+' 至 '+yuan(high)+' 元。仅供预览，未上传或核价。';
  } catch(e){
    if (controller!==run) return;
    feedback.textContent=run.signal.aborted?'已停止预览，未上传数据。':readList?
      '未能核全当前列表，未上传。请确认原页面、店铺和网站权限，回到第一页重新检查。':({
      WEISAS_FILTERS:'请清空筛选，价格类型选全部，回到第一页后重试。',
      WEISAS_PERMISSION:'网站授权已撤销，已停止预览。',
      WEISAS_IDENTITY:'无法核实原店铺，请确认登录和店铺后再检查。'
    })[e.code]??'未能核全销售价。请确认当前是原店销售价第一页，未提交结果。';
  } finally {
    if (controller===run) {
      delete get('merchant').dataset.activePlatform;
      storeName=controller=listPreview=previewBrowser=undefined;
      stop.hidden=true;
      inspect.disabled=forget.disabled=select.disabled=false;
    }
  }
};

const main=document.querySelector('main');
if(window.location.hash==='#bape'){
  showBapePermission(main);
}else{
  for(const {label} of channels)select.add(new Option(label));
  clearMerchant();
  window.addEventListener('workstation-device-changed',clearMerchant);
  window.addEventListener('pagehide',clearMerchant);
  get('merchant').addEventListener('toggle',suggestMerchant);
  inspect.onclick=()=>perform(false);
}
main.hidden=false;
