import {inspectWeisasPrices} from './weisas-price.mjs';
import {channels, permission, inspectCurrent} from './merchant-access.mjs';
const get = id => document.getElementById(id);
const select = get('channel'), inspect = get('inspect'), forget = get('forget'), feedback = get('feedback');
for (const {label} of channels) select.add(new Option(label));
const preview=get('preview'), stop=get('stop-preview');
let storeName, controller;
const selection = () => channels[select.selectedIndex];

async function refresh() {
  const channel = selection();
  get('domain').textContent = '只读取当前页的店铺标识，不提交任务。网站权限适用于 '+channel.host+'。';
  preview.hidden=!storeName || !['bape','aape'].includes(channel.brand);
  forget.hidden = true;
  const authorized = await chrome.permissions.contains(permission(channel));
  if (selection() !== channel) return;
  forget.hidden = !authorized;
  if(!authorized)preview.hidden=true;
  inspect.textContent = authorized ? '检查当前页' : '授权并检查当前页';
}
select.onchange = () => {storeName=undefined;feedback.textContent = ''; void refresh();};
void refresh();

async function perform(revoke) {
  const channel = selection();
  inspect.disabled = forget.disabled = select.disabled = true;
  feedback.textContent = '';
  try {
    storeName=undefined;
    preview.hidden=true;
    if (revoke) {
      const origins = permission(channel).origins;
      await chrome.permissions.remove({origins});
      feedback.textContent = await chrome.permissions.contains({origins})
        ? '权限仍有效，请在 Chrome 中核对。' : '已撤销此网站权限，同网站其他品牌也需重新授权。';
    } else {
      const result = await inspectCurrent(chrome, channel);
      const messages = {
        denied:'未授权，未读取页面。',
        changed:'页面或授权已变更，请在原页面重新检查。',
        wrong:'请在所选业务的商家页面登录并打开对应店铺，再检查当前页。',
        page:'已找到业务页面，尚不能确认当前店铺。',
        identified:'当前页显示的店铺为 '+result.identity+'。尚未与任务核对。'
      };
      if(result.status==='identified'&&['bape','aape'].includes(channel.brand))storeName=result.identity;
      feedback.textContent = messages[result.status]+(storeName?' 如需预览，请从销售价第一页开始，清空筛选。插件会翻到末页，不提交结果。':'');
    }
  } catch {
    feedback.textContent = '无法核实当前页，请检查网站权限、登录和页面加载状态。';
  } finally {
    inspect.disabled = forget.disabled = select.disabled = false;
    await refresh();
  }
}
inspect.onclick = () => perform(false);
forget.onclick = () => perform(true);

stop.onclick=()=>controller?.abort();
window.addEventListener('pagehide',()=>controller?.abort());
preview.onclick=async()=>{
  if(!storeName||controller)return;
  const {brand}=selection();
  if(!['bape','aape'].includes(brand))return;
  controller=new AbortController();
  preview.hidden=inspect.disabled=forget.disabled=select.disabled=true;
  stop.hidden=false;
  feedback.textContent='正在逐页核对销售价，请保持当前店铺和窗口打开。';
  try {
    const result=await inspectWeisasPrices({browser:chrome,brand,storeName,signal:controller.signal});
    controller.signal.throwIfAborted();
    const prices=result.records.map(({sale_price})=>{
      const [whole,fraction='']=sale_price.split('.');
      return BigInt(whole+fraction.padEnd(2,'0'));
    });
    if(!prices.length||prices.length!==result.total||result.store_name!==storeName)throw Error();
    const [low,high]=prices.reduce(([a,b],p)=>[p<a?p:a,p>b?p:b],[prices[0],prices[0]]);
    const yuan=n=>String(n/100n)+'.'+String(n%100n).padStart(2,'0');
    feedback.textContent=storeName+' · 已读取 '+prices.length+' 条销售价，范围 '+yuan(low)+' 至 '+yuan(high)+' 元。仅供预览，未上传或核价。';
  } catch(e){
    feedback.textContent=controller.signal.aborted?'已停止预览，未上传数据。':({
      WEISAS_FILTERS:'请清空筛选，价格类型选全部，回到第一页后重试。',
      WEISAS_PERMISSION:'网站授权已撤销，已停止预览。',
      WEISAS_IDENTITY:'无法核实原店铺，请确认登录和店铺后再检查。'
    })[e.code]??'未能核全销售价。请确认当前是原店销售价第一页，未提交结果。';
  } finally {
    storeName=controller=undefined;
    stop.hidden=true;
    inspect.disabled=forget.disabled=select.disabled=false;
  }
};
