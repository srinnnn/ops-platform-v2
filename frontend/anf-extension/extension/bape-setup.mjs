import { bapeSite } from './bape-page.mjs';

async function readDesk(browser,sender) {
  let tab=sender.tab;
  if (!tab) {
    const tabs=await browser.tabs.query({url:'https://rscsiyu-sit.baozun.com/*'});
    const open=tabs.filter(item=>!item.discarded && !item.pendingUrl && item.status!=='loading');
    tab=open.find(item=>item.active) ?? open[0];
  }
  if (!tab) return {failure:'offline'};
  const target={frameId:0};
  if (sender.tab && sender.documentId) target.documentId=sender.documentId;
  return await browser.tabs.sendMessage(tab.id,{kind:'bape-availability'},target) ?? {failure:'unknown'};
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
