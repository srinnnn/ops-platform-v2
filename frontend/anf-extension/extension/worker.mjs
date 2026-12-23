import { activityGate as gate } from './background.js';
import { closureRequest } from './bape-closure.mjs';
import { inspectBapeIdentity } from './bape-identity.mjs';
import { bapeSite } from './bape-page.mjs';
import { readDesk, bapeSetup } from './bape-setup.mjs';
import { connection } from './connection.mjs';
import { archiveStep, couponStep } from './coupon-task.mjs';
import { promotionReader } from './rapido-promotion.mjs';
import { vault } from './vault.mjs';

const alarm = 'device-check';
async function schedule(enabled) {
  const current = await chrome.alarms.get(alarm);
  if (!enabled) {
    if (current) await chrome.alarms.clear(alarm);
  } else if (current?.periodInMinutes !== 0.5) {
    await chrome.alarms.create(alarm, { periodInMinutes: 0.5 });
  }
}

// The current workstation uses one-shot messages. Legacy task and preview
// ports must never start a second run alongside the registered activity.
chrome.runtime.onConnect.addListener(port => port.disconnect());
chrome.runtime.onMessage.addListener(promotionReader(chrome,gate));
const navigation = {openTab: url => chrome.tabs.create({ url })};
gate.openBapePermission=()=>navigation.openTab(chrome.runtime.getURL('options.html')+'#bape');
const run = connection({
  archive: params => archiveStep({...params,browser:chrome}),
  gate, enableBape:true, coupon: params => couponStep({...params,browser:chrome,enableBape:true}),
  async forgetSites(){
    const optional=chrome.runtime.getManifest().optional_host_permissions;
    const {origins}=await chrome.permissions.getAll();
    const granted=origins.filter(origin=>optional.includes(origin));
    if(granted.length)await chrome.permissions.remove({origins:granted});
    const remaining=await chrome.permissions.getAll();
    if(remaining.origins.some(origin=>optional.includes(origin)))throw Error('REVOKE_PENDING');
  },
  store: vault, schedule, version: chrome.runtime.getManifest().version,
  openTab: navigation.openTab
});
// A portal identity signal is only a stop condition. No page can invoke
// connection controls or receive device details through this channel.
gate.confirmOwner=employee=>run('owner',employee);
gate.bapeSetup=(sender,requestId)=>bapeSetup(chrome,sender,async info=>{
  const check=merchant=>run('bape-setup',{...info,requestId,merchant});
  const state=await check();
  if(state!=='ready'||!sender.tab)return state;
  return check(await inspectBapeIdentity(chrome));
});
gate.bapePlatform=async()=>{
  if(!await chrome.permissions.contains(bapeSite))return [];
  const desk=await readDesk(chrome,{});
  if(!desk.person || desk.failure)return [];
  const state=await run('bape-setup',{...desk,permission:true});
  if(state!=='ready')return [];
  const identity=await inspectBapeIdentity(chrome);
  if(identity==='permission')return [];
  const label={verified:'connected',login:'signedOut',missing:'offline'}[identity]??'unknown';
  return [{name:'BAPE 智慧商城',state:label}];
};

// Only the existing extension permission screen can initiate a confirmation.
// A status query, website message or reconnect cannot approve a binding.
async function startBapeConnection(){
  const desk=await readDesk(chrome,{});
  if(!desk.person || desk.failure || !await chrome.permissions.contains(bapeSite))return {ok:false};
  const state=await run('bape-setup',{...desk,permission:true});
  if(state!=='unregistered' && state!=='approval')return {ok:state==='ready'||state==='offline'};
  const current=await run('owner',desk.person);
  if(!['empty','approving'].includes(current.mode)||current.pending)return {ok:false};
  const result=await run('connect',current.handle);
  return {ok:result.state==='approving'};
}
gate.notify=()=>chrome.runtime.sendMessage?.({kind:'workstation-device-changed'}).catch(()=>{});
gate.closedBape=()=>chrome.action?.setBadgeText?.({text:''}).catch(()=>{});
async function update(action,handle){
  const view=await run(action,handle);
  const badge=view.state==='taskUnconfirmed'||view.state==='denied'||view.state==='offline' ? '!'
    :view.state==='connected' ? ({login:'登录',review:'复核',uncertain:'!'})[view.coupon]??'' : '';
  if(chrome.action?.setBadgeText)await chrome.action.setBadgeText({text:badge}).catch(()=>{});
  return view;
}
const wake = () => { void update('tick'); };
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
chrome.alarms.onAlarm.addListener(event => { if (event.name === alarm) wake(); });
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const { action, handle } = message ?? {};
  const options = chrome.runtime.getURL('options.html');
  if(message?.kind==='bape-closure'){
    if(!closureRequest(message,sender,chrome.runtime.id))return false;
    run('bape-closure',message).then(result=>reply(result.ok ? result : {ok:false}),()=>reply({ok:false}));
    return true;
  }
  if(message?.kind==='bape-connect' && Object.keys(message).length===1 &&
      sender.id===chrome.runtime.id && sender.frameId===0 && sender.url===options+'#bape' &&
      Number.isInteger(sender.tab?.id) && sender.tab.url===sender.url && !sender.tab.pendingUrl){
    startBapeConnection().then(reply,()=>reply({ok:false}));
    return true;
  }
  if (sender.id !== chrome.runtime.id || sender.url !== options || sender.frameId !== 0 ||
      !Number.isInteger(sender.tab?.id) || sender.tab.url !== options || sender.tab.pendingUrl ||
      !['view', 'cancel', 'connect', 'check', 'pause', 'resume', 'revoke', 'clear'].includes(action)) return false;
  void update(action, handle).then(reply);
  return true;
});
