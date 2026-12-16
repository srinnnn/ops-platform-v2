import { installJobs } from './jobs.js';
import { installRelay } from './relay.js';
import { connection } from './connection.mjs';
import { couponStep } from './coupon-task.mjs';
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

const gate = { readers: new Set(), changing: false };
const jobs=installJobs(chrome,gate);
installRelay(chrome, gate);
const run = connection({
  gate, coupon: params => couponStep({...params,browser:chrome}),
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
async function update(action,handle){
  const view=await run(action,handle);
  const badge=view.state==='taskUnconfirmed'||view.state==='denied'||view.state==='offline' ? '!'
    :view.state==='connected' ? ({login:'登录',review:'复核',uncertain:'!'})[view.coupon]??'' : '';
  if(chrome.action?.setBadgeText)await chrome.action.setBadgeText({text:badge}).catch(()=>{});
  return {...view,activity:jobs.active()};
}
const wake = () => { void update('tick'); };
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
chrome.alarms.onAlarm.addListener(event => { if (event.name === alarm) wake(); });
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const { action, handle } = message ?? {};
  if (sender.tab || sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html') ||
      !['view', 'cancel', 'connect', 'check', 'pause', 'resume', 'revoke', 'clear', 'activity'].includes(action)) return false;
  if(action==='activity')void jobs.focus().then(focused=>reply({focused}));
  else void update(action, handle).then(reply);
  return true;
});
