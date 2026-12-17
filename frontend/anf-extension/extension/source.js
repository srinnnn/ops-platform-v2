'use strict';

function own(message,sender) {
  return sender?.id===chrome.runtime.id && !sender.tab &&
    ['ANF','HCO'].includes(message?.brand) && typeof message.activityId==='string' &&
    /^P\d{1,79}$/.test(message.activityId);
}

async function identify(brand,activityId,signal) {
  const shop=brand+'0S01';
  const api=globalThis.pioneerAPI(shop);
  const detail=await api.detail(activityId,signal);
  const scope=globalThis.activityScope({brand,activityId,detail});
  return {shop,api,scope,detail};
}

chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if (message?.kind!=='check' || !own(message,sender)) return;
  identify(message.brand,message.activityId,AbortSignal.timeout(15000)).then(
    ()=>reply({ready:true}),
    error=>reply(error.code==='LOGIN_REQUIRED' ? {ready:false} :
      {denied:true,message:'未能核实活动编号、店铺权限或商品范围，请检查 Pioneer 中的活动。'}));
  return true;
});

chrome.runtime.onConnect.addListener(port=>{
  if (port.name!=='review' || port.sender?.id!==chrome.runtime.id || port.sender.tab) return;
  const control=new AbortController();
  let started=false;
  port.onDisconnect.addListener(()=>control.abort());
  function send(data) {
    if (!control.signal.aborted) port.postMessage(data);
  }
  port.onMessage.addListener(async m=>{
    if (started || !own(m,port.sender)) return;
    started=true;
    try {
      const capture=await globalThis.collectReview({
        brand:m.brand,activityId:m.activityId,signal:control.signal,
        onProgress:({read,total})=>send({kind:'progress',read,total})
      });
      send({kind:'result',capture});
    } catch(error) {
      send({kind:'failed',login:error.code==='LOGIN_REQUIRED'});
    } finally {control.abort();}
  });
});
