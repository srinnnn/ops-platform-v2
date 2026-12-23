import { bapeSite } from './bape-page.mjs';

export async function readDesk(browser,sender) {
  const message={kind:'bape-availability'};
  if (sender.tab) {
    // A page request belongs to this document only, even when another tab can respond.
    const target={frameId:0};
    if (sender.documentId) target.documentId=sender.documentId;
    return await browser.tabs.sendMessage(sender.tab.id,message,target) ?? {failure:'unknown'};
  }
  const tabs=await browser.tabs.query({url:'https://rscsiyu-sit.baozun.com/*'});
  const open=tabs.filter(tab=>!tab.discarded && !tab.pendingUrl && tab.status!=='loading');
  // A tab opened before installation has no content script. An actual reply,
  // including an identity or permission failure, is final.
  for (const tab of open.sort((a,b)=>Number(!!b.active)-Number(!!a.active))) {
    const reply=await browser.tabs.sendMessage(tab.id,message,{frameId:0}).catch(()=>undefined);
    if (reply!=null) return reply;
  }
  return {failure:open.length?'unknown':'offline'};
}

export async function bapeSetup(browser,sender,inspect) {
  const desk=await readDesk(browser,sender).catch(()=>({failure:'unknown'}));
  // A signed-out page must learn nothing about local registration or permissions.
  if (sender.tab && !desk.person) return {state:desk.failure==='offline'?'offline':'unknown'};
  let permission;
  try { permission=await browser.permissions.contains(bapeSite); }
  catch { /* Only an explicit grant can establish readiness. */ }
  const report=await inspect({...desk,permission});
  const result=typeof report==='string'?{state:report}:report;
  return typeof permission==='boolean' ? {...result,permission} : result;
}
