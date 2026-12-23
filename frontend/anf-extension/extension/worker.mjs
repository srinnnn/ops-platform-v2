import { activityGate as gate } from './background.js';
import { bapeSetup } from './bape-setup.mjs';
import { connection } from './connection.mjs';
import { clearanceTask } from './clearance-task.mjs';
import { clearanceSource } from './clearance-source.mjs';
import { couponStep } from './coupon-task.mjs';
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
const run = connection({
  gate, enableBape:true, coupon: params => couponStep({...params,browser:chrome,enableBape:true}),
  // No production Pioneer adapter is provided until current-shop identity and
  // page execution are verified. This path therefore fails before claiming.
  clearance: clearanceTask(),
  clearanceSource: clearanceSource(),
  async forgetSites(){
    const optional=chrome.runtime.getManifest().optional_host_permissions;
    const {origins}=await chrome.permissions.getAll();
    const granted=origins.filter(origin=>optional.includes(origin));
    if(granted.length)await chrome.permissions.remove({origins:granted});
    const remaining=await chrome.permissions.getAll();
    if(remaining.origins.some(origin=>optional.includes(origin)))throw Error('REVOKE_PENDING');
  },
  store: vault, schedule, version: chrome.runtime.getManifest().version,
  openTab: url => chrome.tabs.create({ url })
});
// A portal identity signal is only a stop condition. No page can invoke
// connection controls or receive device details through this channel.
gate.confirmOwner=employee=>run('owner',employee);
gate.clearance=trigger=>run('clearance',trigger);
gate.clearanceSource=trigger=>run('clearance-source',trigger);
gate.abortDevice=()=>run('abort-active');
gate.bapeSetup=(sender,requestId)=>bapeSetup(chrome,sender,info=>run('bape-setup',{...info,requestId}));
gate.notify=()=>chrome.runtime.sendMessage?.({kind:'workstation-device-changed'}).catch(()=>{});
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
  if (sender.id !== chrome.runtime.id || sender.url !== options || sender.frameId !== 0 ||
      !Number.isInteger(sender.tab?.id) || sender.tab.url !== options || sender.tab.pendingUrl ||
      !['view', 'cancel', 'connect', 'check', 'pause', 'resume', 'revoke', 'clear'].includes(action)) return false;
  void update(action, handle).then(reply);
  return true;
});
