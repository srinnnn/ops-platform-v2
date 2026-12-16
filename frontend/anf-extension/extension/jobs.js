export function installJobs(chrome,gate,schedule=setTimeout){
  const portalOrigin='https://rscsiyu-sit.baozun.com';
  const pioneerOrigin='https://pioneer.baozun.com';
  // Imported by the service worker. A task is bound to the progress tab we created.
  const progressUrl = portalOrigin + '/downloads#anf-job-v2';
  const listUrl = pioneerOrigin + '/marketing/promotion/list';
  let activeJob;
  const pause = ms => new Promise(resolve => schedule(resolve, ms));
  function fromPortal(sender) {
    return sender?.id === chrome.runtime.id && sender.tab && sender.frameId === 0 &&
      sender.origin === portalOrigin && sender.url?.startsWith(portalOrigin + '/');
  }
  function release(job){
    clearTimeout(job.timer);
    gate.readers.delete(job);
    if(activeJob===job)activeJob=undefined;
  }
  chrome.runtime.onMessage.addListener((m, sender, respond) => {
    if (!fromPortal(sender) || m.kind !== 'start-job') return;
    const {brand, activityId, preparation_id, preview_sha256} = m;
    if (gate.changing || activeJob || !['ANF','HCO'].includes(brand) || !/^P[0-9]{1,79}$/.test(activityId) ||
        !/^[a-f0-9]{64}$/.test(preview_sha256) || !/^[\w-]{1,128}$/.test(preparation_id)) {
      respond(false); return;
    }
    const job = activeJob = {binding:{brand,activityId,preparation_id,preview_sha256}};
    gate.readers.add(job);
    chrome.tabs.create({url:progressUrl,active:true}).then(tab => {
      if(!Number.isInteger(tab?.id)){release(job);respond(false);return;}
      job.tabId = tab.id;
      job.timer = schedule(() => { if (activeJob === job && !job.started) {
        release(job);
        job.port?.disconnect();
      } }, 45000);
      respond(true);
    }, () => { release(job); respond(false); });
    return true;
  });
  chrome.tabs.onRemoved.addListener(id => {
    if (activeJob?.tabId === id) {
      const job = activeJob;
      release(job);
      job.reader?.disconnect();
    }
  });
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'anf-task') return;
    const job = activeJob;
    if (!job || !fromPortal(port.sender) || port.sender.url !== progressUrl ||
        port.sender.tab.id !== job.tabId || job.port) { port.disconnect(); return; }
    job.port = port;
    let done = false;
    const live = () => activeJob === job && !done;
    function close() {
      done = true;
      job.reader?.disconnect();
    }
    function send(reply) { if (live()) port.postMessage(reply); }
    function stop(message) { send({kind:'result',ok:false,message}); close(); }
    port.onDisconnect.addListener(()=>{close();release(job);});
    port.onMessage.addListener(m => {
      if (!live()) return;
      if (m.kind === 'identify') send({kind:'binding',...job.binding});
      if (m.kind === 'start' && !job.started) {
        job.started = true;
        clearTimeout(job.timer);
        locate(0).catch(() => stop('无法打开先锋，请检查浏览器登录和店铺权限。'));
      }
    });
    async function locate(attempt, original) {
      const {brand, activityId} = job.binding;
      send({kind:'progress', stage:'CHECK_LOGIN',message:'正在确认先锋登录和店铺。'});
      const tab = original || await chrome.tabs.create({url:listUrl,active:false});
      let jumps = 0, waiting = false, blocked = false;
      const deadline = Date.now() + 15 * 60000;
      while (live() && Date.now() < deadline) {
        await pause(2000);
        if (!live()) return;
        const all = await chrome.tabs.query({url:pioneerOrigin + '/*'});
        const allowSwitch = all.length === 1 && all[0].id === tab.id;
        const current = await chrome.tabs.get(tab.id);
        if (!live()) return;
        if (current.status === 'loading') continue;
        let state;
        if (!current.url) state = 'login';
        else if (current.url.startsWith(pioneerOrigin + '/')) {
          state = await chrome.tabs.sendMessage(tab.id,{kind:'navigate',brand,activityId,allowSwitch},
            {frameId:0}).catch(()=>'loading');
        } else return stop('先锋地址发生变化，请核实登录入口。');
        if (!live()) return;
        if (state === 'matched') {
          send({kind:'progress',stage:'ACTIVITY',message:'活动已确认，准备读取商品。'});
          const reader = job.reader = chrome.tabs.connect(tab.id,{name:'anf-pioneer',frameId:0});
          reader.onDisconnect.addListener(async () => {
            if (job.reader !== reader || !live()) return;
            job.reader = undefined;
            if (!attempt) {
              // Only resume an identified Pioneer sign-in or the same tab returning to Pioneer.
              try {
                for (let i = 0; i < 45 && live(); i++) {
                  await pause(2000);
                  const latest = await chrome.tabs.get(tab.id);
                  if (!live()) return;
                  if (latest.status === 'loading') continue;
                  if (!latest.url) {
                    if (i === 0) await chrome.tabs.update(tab.id,{active:true});
                    send({kind:'progress',stage:'LOGIN_REQUIRED',message:'等待先锋重新登录。'});
                    continue;
                  }
                  if (!latest.url.startsWith(pioneerOrigin + '/')) break;
                  const check = await chrome.tabs.sendMessage(tab.id,{kind:'probe',brand,activityId},{frameId:0});
                  if (check === 'login' || check === 'matched' || latest.url.startsWith(listUrl) ||
                      latest.url.startsWith(pioneerOrigin+'/dashboard')) return await locate(1,tab);
                  break;
                }
              } catch { /* The tab was closed or the page is no longer accessible. */ }
            }
            if (live()) stop('先锋页面已断开，请重新核对活动。');
          });
          reader.onMessage.addListener(reply => {
            if (job.reader !== reader || !live()) return;
            if (reply.kind === 'result' && !reply.ok && reply.reason === 'login' && !attempt) {
              job.reader = undefined;
              reader.disconnect();
              locate(1).catch(()=>stop('恢复登录后未能重新读取，请重新核对。'));
              return;
            }
            send(reply);
            if (reply.kind === 'result') close();
          });
          reader.postMessage({brand,activityId});
          return;
        }
        if (state === 'denied' || state === 'error') return stop('无法核实先锋店铺或活动权限，请检查账号和活动编号。');
        if (state === 'login') {
          if (!waiting) {
            send({kind:'progress',stage:'LOGIN_REQUIRED',message:'请在先锋完成登录，随后自动继续。'});
            await chrome.tabs.update(tab.id,{active:true});
          }
          waiting = true;
          continue;
        }
        waiting = false;
        if (state === 'other') {
          if (++jumps > 2) return stop('未能进入促销管理，请检查先锋访问权限。');
          await chrome.tabs.update(tab.id,{url:listUrl});
        }
        if (state === 'shop' && !allowSwitch) {
          if (!blocked) send({kind:'progress',stage:'SHOP',message:'其他先锋页面正在使用不同店铺，请先在先锋确认目标店铺。'});
          blocked = true;
        } else {
          blocked = false;
          send({kind:'progress',stage:state === 'shop'?'SHOP':'ACTIVITY',
            message:state === 'shop'?'正在核对目标店铺。':'正在查找活动 '+activityId+'。'});
        }
      }
      if (live()) stop('等待登录或活动查询超时，请在工作台重新核对。');
    }
  });

  return {
    active:()=>Boolean(activeJob),
    async focus(){
      const id=activeJob?.tabId;
      if(!Number.isInteger(id))return false;
      try{
        const tab=await chrome.tabs.get(id);
        if(tab.url!==progressUrl||tab.pendingUrl||id!==activeJob?.tabId)return false;
        await chrome.tabs.update(id,{active:true});
        return true;
      }catch{return false;}
    }
  };
}
