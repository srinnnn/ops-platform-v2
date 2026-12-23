(() => {
  'use strict';
  const origin = 'https://rscsiyu-sit.baozun.com';
  if (window !== window.top || location.origin !== origin) return;

  const pending = new Map();
  const promotions = new Map();
  const brands = ['ANF', 'HCO'];
  const brandIds = {ANF:'e4df136a99874a164cf5910e8f8921c9',HCO:'ac21743329a6a4f80f7be4438c19c5ef'};
  const operations = ['get', 'claim', 'progress', 'finish', 'fail'];
  const post = data => window.postMessage(data, origin);
  let heartbeat;
  let owner, session=0;

  async function online() {
    try { await chrome.runtime.sendMessage({kind:'desk-online'}); }
    catch { /* The next heartbeat registers the page again. */ }
  }
  function start() {
    if (heartbeat !== undefined) return;
    heartbeat = setInterval(online, 20000);
    online();
    window.dispatchEvent?.(new Event('portal-auth-check'));
  }
  window.addEventListener('pageshow', start);
  window.addEventListener('portal-auth-confirmed', async event=>{
    const employee_id=event.detail?.employee_id;
    if(heartbeat===undefined || typeof employee_id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(employee_id))return;
    if (owner!==undefined && employee_id!==owner) session++;
    owner=employee_id;
    // This signal can stop a displaced registration, never approve or resume it.
    try {await chrome.runtime.sendMessage({kind:'desk-owner',employee_id});}
    catch { /* A closed tab cannot confirm another employee. */ }
  });
  window.addEventListener('portal-auth-expired', async () => {
    if (heartbeat===undefined) return;
    session++;
    owner=null;
    try { await chrome.runtime.sendMessage({kind:'desk-expired'}); }
    catch { /* A stopped background worker has no in-memory activity. */ }
    for (const finish of pending.values()) finish({ok:false,status:401});
  });
  window.addEventListener('pagehide', () => {
    session++;
    owner=undefined;
    clearInterval(heartbeat);
    heartbeat = undefined;
    for (const finish of pending.values()) finish({ok:false});
  });

  async function read(suffix,signal,requireSuccess=false) {
    const response=await fetch(origin+'/api/core/v1/me'+suffix,{
      method:'GET',credentials:'same-origin',mode:'same-origin',redirect:'error',cache:'no-store',signal
    });
    if (response.status===200) return response.json();
    if (requireSuccess) throw Object.assign(Error(),{status:response.status});
  }

  async function coreCsrf() {
    return decodeURIComponent((await cookieStore.get('__Host-ops-core-csrf'))?.value ?? '');
  }

  // Only the isolated desk talks to P4. The page supplies no operation,
  // site, activity or claim and cannot receive the collected evidence.
  async function promotion({task_id,employee_id}) {
    const id=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
    if (!id(task_id) || typeof employee_id!=='string' || !/^[\w-]{1,128}$/.test(employee_id) ||
        promotions.has(task_id) || !['/workspace/workbench-p3','/workspace/workbench-p4'].includes(location.pathname)) return;
    const brands=new URLSearchParams(location.search).getAll('brand_id');
    if (brands.length!==1 || brands[0]!=='842552234f8c9496f6c55ba2359ae221') return;
    const current=session, deskUrl=location.href;
    const valid=()=>heartbeat!==undefined && current===session && location.href===deskUrl &&
      (owner===undefined || owner===employee_id);
    if (!valid()) return;
    const notify=phase=>{if(valid())post({type:'ops-rapido-promotion-receipt',task_id,phase});};
    async function write(operation,body) {
      if (!valid()) throw Error();
      const me=await read('',AbortSignal.timeout(10000));
      if (!valid() || me?.status!=='ACTIVE' || me.employee_id!==employee_id) throw Error();
      // Read only the Portal's anti-CSRF value, never a merchant cookie.
      const csrf=await coreCsrf();
      if (!valid() || !csrf) throw Error();
      const url=origin+'/api/p4/v1/rapido/promotion-reader/'+operation;
      const reply=await fetch(url,{method:'POST',mode:'same-origin',credentials:'same-origin',
        cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(60000),
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)});
      if (!valid() || reply.status!==200 || reply.redirected || reply.url!==url) throw Error();
      return reply;
    }
    promotions.set(task_id,valid);
    try {
      const claim=await (await write('claim',{task_id})).json();
      if (!valid() || claim?.task_id!==task_id || claim.employee_id!==employee_id || !id(claim.claim_id)) throw Error();
      const {claim_id,action,scope}=claim;
      notify('claimed');
      let answer;
      try {
        answer=await chrome.runtime.sendMessage({kind:'rapido-promotion',task_id,action,scope});
      } catch { /* A disconnected reader has no confirmed result. */ }
      if (!valid()) return;
      if (answer?.result) {
        // A lost response to complete is uncertain. Never follow it with fail.
        await write('complete',{task_id,claim_id,result:answer.result});
        notify('sent');
      } else {
        const reason=['LOGIN','UNAVAILABLE','MISMATCH'].includes(answer?.reason)?answer.reason:'INTERRUPTED';
        await write('fail',{task_id,claim_id,reason});
        notify('failed');
      }
    } catch {
      notify('failed');
    } finally {
      promotions.delete(task_id);
    }
  }

  const bapeBrand='b3fcfcc319ba669fae2a92780cc62601';
  const closureDesk=origin+'/workspace/workbench-p4?brand_id='+bapeBrand;
  const closureDigest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
  let closureRun, closureReady, closureSent, unsentArchive;

  // The page can request a check, but cannot supply the revision, challenge,
  // employee or proof. Only Core can attest that the old execution was frozen.
  function closurePhase(row,task,execution) {
    if (row?.task_id!==task || row.execution_id!==execution || row.brand_id!==bapeBrand ||
        row.application_id!=='p4-bape-price-verification' || row.shop_id!=='22' ||
        !Number.isSafeInteger(row.revision) || row.revision<1 ||
        typeof row.device_suffix!=='string' || !row.device_suffix || row.device_suffix.length>12 ||
        !['READY','BUSY','OFFLINE','UNKNOWN','QUARANTINED'].includes(row.device_status) ||
        !(row.last_heartbeat_at===null || typeof row.last_heartbeat_at==='string' && Number.isFinite(Date.parse(row.last_heartbeat_at))) ||
        row.can_unlock!==false || row.can_cancel!==false || !closureDigest(row.device_confirmation?.challenge)) throw Error();
    const {phase}=row.device_confirmation;
    if (['REQUIRED','ARCHIVE_REQUIRED','SNAPSHOT_REQUIRED','ARCHIVING'].includes(phase) &&
        row.state==='OUTCOME_UNKNOWN' && row.store_held===true &&
        row.closure_received===false && row.recovery_mode==='NONE') return phase;
    if (phase==='RECEIVED' && row.state==='FAILED' && row.store_held===false &&
        row.closure_received===true && row.recovery_mode==='MANUAL') return phase;
    if (phase==='ARCHIVED' && row.state==='EXECUTION_COMPLETED' && row.store_held===false &&
        row.closure_received===true && row.recovery_mode==='AUTO') return phase;
    throw Error();
  }

  async function bapeClosure(task_id,execution_id,button) {
    if (heartbeat===undefined || location.href!==closureDesk ||
        ![task_id,execution_id].every(id=>typeof id==='string' && /^[a-f0-9]{32}$/.test(id))) return;
    const key=task_id+execution_id, current=session;
    const notify=state=>post({type:'OPS_BAPE_CLOSURE_RESULT_V1',task_id,execution_id,state});
    if (closureRun?.current===current && closureRun.writing && closureRun.key!==key) return;
    if (closureRun?.key===key && closureRun.current===current) {
      if (closureRun.writing) return notify('pending');
      if (!button) return;
    }
    const ready=closureReady;
    if (button && (ready?.key!==key || ready.current!==current ||
        button.hasAttribute('data-bape-archive')!==ready.archive)) return;
    // A periodic check must not consume the ready state while the button
    // remains visible. A click supersedes that read and checks everything anew.
    if (button || ready?.key!==key) closureReady=undefined;
    const run=closureRun={key,current,writing:!!button};
    const path=origin+'/api/core/v1/automation/review-recovery/'+execution_id;
    const live=()=>closureRun===run && heartbeat!==undefined && session===current && location.href===closureDesk;
    let employee_id=button?ready.employee_id:undefined;
    function verify() {
      if (!live() || owner===null || owner!==undefined && employee_id && owner!==employee_id ||
          button && !closureSent && (!button.isConnected || button.ownerDocument!==window.document ||
            !button.hasAttribute('data-bape-closure') || button.hasAttribute('data-bape-archive')!==ready.archive ||
            button.dataset.taskId!==task_id ||
            button.dataset.executionId!==execution_id)) throw Error();
    }
    async function request(url,write) {
      verify();
      const response=await fetch(url,{method:write?'POST':'GET',mode:'same-origin',credentials:'same-origin',
        cache:'no-store',redirect:'error',referrerPolicy:write?'origin':'no-referrer',signal:AbortSignal.timeout(10000),...write});
      verify();
      if (response.status!==200 || response.redirected || response.url!==url) throw Error();
      if (!write) return response.json();
    }
    async function identity() {
      const me=await request(origin+'/api/core/v1/me');
      if (me?.status!=='ACTIVE' || me.is_superadmin!==true || typeof me.employee_id!=='string' ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(me.employee_id) || employee_id && me.employee_id!==employee_id) throw Error();
      employee_id=me.employee_id;
      verify();
    }
    async function recovery() {
      await identity();
      const row=await request(path+'?brand_id='+bapeBrand);
      const phase=closurePhase(row,task_id,execution_id);
      await identity();
      const archive=['ARCHIVE_REQUIRED','SNAPSHOT_REQUIRED','ARCHIVING','ARCHIVED'].includes(phase);
      const previous=closureSent??(ready?.key===key && ready.current===current?ready:undefined);
      if (previous && (previous.key!==key || previous.employee_id!==employee_id ||
          previous.archive!==archive || archive && row.revision!==previous.revision+(phase==='ARCHIVED'?1:0)))
        throw Error();
      return {phase,archive,snapshot:phase==='SNAPSHOT_REQUIRED',revision:row.revision,challenge:row.device_confirmation.challenge};
    }
    async function worker(operation,challenge) {
      verify();
      const result=await chrome.runtime.sendMessage({kind:'bape-closure',operation,employee_id,task_id,execution_id,challenge});
      verify();
      if (result?.ok!==true) throw Error();
      return result;
    }
    try {
      if (button) {
        if(ready.archive&&!closureSent)unsentArchive=ready;
        notify('pending');
      }
      let row=await recovery();
      if (button && !closureSent) {
        const {revision,challenge,archive,snapshot}=row;
        if (row.phase!==ready.phase ||
            revision!==ready.revision || challenge!==ready.challenge) throw Error();
        const csrf=await coreCsrf();
        if (!csrf) throw Error();
        const {proof,code_challenge}=await worker(snapshot?'archiveSnapshotConfirm':archive?'archiveConfirm':'confirm',challenge);
        if (!closureDigest(proof)) throw Error();
        if (archive && (typeof code_challenge!=='string' || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(code_challenge))) throw Error();
        await identity();
        verify();
        closureSent={key,employee_id,revision,archive,challenge};
        unsentArchive=undefined;
        try {
          await request(path,{headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
            body:JSON.stringify({brand_id:bapeBrand,task_id,expected_revision:revision,
              idempotency_key:(snapshot?'bape-snapshot-':archive?'bape-archive-':'bape-closure-')+execution_id,action:archive?'ARCHIVE':'UNLOCK',
              device_confirmation:archive?{challenge,proof,code_challenge}:{challenge,proof}})});
        } catch { /* Even a lost POST response is followed only by a read. */ }
        row=await recovery();
      }
      if (row.phase==='ARCHIVING') {
        // Only a fresh Core read can resume a previously confirmed archive.
        closureReady=undefined;
        closureSent??={key,employee_id,revision:row.revision,archive:true};
        closureSent.accepted=true;
        unsentArchive=undefined;
        run.writing=true;
        notify('pending');
        const state=await worker('archiveRun',row.challenge);
        if(state.unconfirmed)notify('unconfirmed');
      } else if (row.phase==='RECEIVED'||row.phase==='ARCHIVED') {
        closureReady=undefined;
        if (closureSent && row.revision<=closureSent.revision) throw Error();
        await worker(row.archive?'archiveReceived':'received',row.challenge);
        closureSent=undefined;
        notify('closed');
      } else if (closureSent && (!row.archive||closureSent.accepted||row.challenge===closureSent.challenge)) {
        notify('pending');
      } else {
        const state=await worker(row.snapshot?'archiveSnapshotInspect':row.archive?'archiveInspect':'inspect',row.challenge);
        if(closureSent && !state.reconfirm)return notify('pending');
        const unsent=unsentArchive?.key===key&&unsentArchive.current===current&&
          unsentArchive.employee_id===employee_id&&unsentArchive.revision===row.revision;
        unsentArchive=undefined;
        closureSent=undefined;
        closureReady={key,current,employee_id,phase:row.phase,archive:row.archive,revision:row.revision,challenge:row.challenge};
        notify(row.archive&&(state.reconfirm||unsent)?'reconfirm':'ready');
      }
    } catch {
      if (live()) {
        closureReady=undefined;
        notify(closureSent?.key===key?'pending':'unavailable');
      }
    } finally {
      if (closureRun===run) closureRun=undefined;
    }
  }
  window.document?.addEventListener('click',event=>{
    if (!event.isTrusted) return;
    const button=event.target?.closest?.('button[data-bape-closure]:enabled');
    if (button) return bapeClosure(button.dataset.taskId,button.dataset.executionId,button);
  },true);

  const bapeList='/device-bindings?brand_id='+bapeBrand+'&application_id=p4-bape-price-verification&client=chrome';
  async function bapeEmployee(current,signal) {
    const me=await read('',signal,true);
    if (session!==current || heartbeat===undefined || me?.status!=='ACTIVE' ||
        typeof me.employee_id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(me.employee_id) ||
        owner && owner!==me.employee_id) throw Error();
    return me.employee_id;
  }
  // Only our worker receives the matching keys. No binding, name, account
  // identifier or server response is sent through window.postMessage.
  async function bapeAvailability() {
    const current=session, signal=AbortSignal.timeout(4000);
    let person;
    try {
      person=await bapeEmployee(current,signal);
      const result=await read(bapeList,signal,true);
      if (current!==session || signal.aborted || !Array.isArray(result?.items)) throw Error();
      const seen=new Set();
      const items=result.items.map(item=>{
        const {binding_id,resource_id,resource_generation}=item;
        const expires=Date.parse(item.expires_at);
        if (item.employee_id!==person || item.client!=='chrome' || item.revoked!==false || item.redeemed!==true ||
            !Array.isArray(item.ready_brand_ids) || item.ready_brand_ids.length!==1 || item.ready_brand_ids[0]!==bapeBrand ||
            ![binding_id,resource_id].every(id=>typeof id==='string' && /^[a-f0-9]{32}$/.test(id)) || seen.has(binding_id) ||
            !Number.isSafeInteger(resource_generation) || resource_generation<1 ||
            typeof item.expires_at!=='string' || !Number.isFinite(expires)) throw Error();
        seen.add(binding_id);
        return {binding_id,resource_id,resource_generation,expires};
      });
      return {person,items};
    } catch (error) {
      if (current!==session || error.status===401) return {failure:'offline'};
      return {person,failure:error.status===403?'denied':'unknown'};
    }
  }
  async function bapeSetup(requestId) {
    const current=session;
    let result;
    try { result=await chrome.runtime.sendMessage({kind:'bape-setup',requestId}); }
    catch { /* A disconnected extension cannot confirm readiness. */ }
    if (session!==current || heartbeat===undefined) return;
    const states=['unregistered','approval','permission','offline','ready','paused','switched',
      'expired','busy','denied','unknown','upgrade','pauseUnconfirmed','revoking',
      'wrongShop','login','missing','ambiguous'];
    const permission=result?.permission;
    const state=states.includes(result?.state) && (result.state!=='ready'||permission===true) ? result.state : 'unknown';
    const blocked=result?.blocked;
    post({type:'OPS_BAPE_SETUP_RESULT_V1',requestId,state,...(state==='ready'?{merchantVerified:true}:{}),...(typeof permission==='boolean'?{permission}:{}),
      ...(state!=='ready' && typeof blocked==='string' && /^[a-f0-9]{64}$/.test(blocked)?{blocked}:{})});
  }
  window.document?.addEventListener('click',async event=>{
    if (heartbeat===undefined || !event.isTrusted || !event.target?.closest?.('button[data-bape-setup]:enabled')) return;
    try {
      await bapeEmployee(session,AbortSignal.timeout(4000));
      await chrome.runtime.sendMessage({kind:'bape-options'});
    } catch { /* Opening settings requires a live, signed-in workspace. */ }
  });

  async function preflight({requestId,employeeId,brand,activityId}) {
    if (!brands.includes(brand) || typeof activityId!=='string' || !/^P[0-9]{1,79}$/.test(activityId) ||
        typeof employeeId!=='string' || !/^[\w-]{1,128}$/.test(employeeId)) return;
    const current=session;
    const valid=()=>session===current && heartbeat!==undefined && (owner===undefined || owner===employeeId);
    const send=code=>post({type:'OPS_ANF_PREFLIGHT_RESULT_V2',requestId,brand,activityId,code,ok:code==='MATCH',
      ...(code==='MATCH'?{version:chrome.runtime.getManifest().version}:{}),
      ...(code==='BRAND_MISMATCH'?{actualBrand:brand==='ANF'?'HCO':'ANF'}:{})});
    if (!valid()) return send('DESK_REQUIRED');
    const signal=AbortSignal.timeout(19000);
    const app='p4-anf-hco-review';
    const brandId=brandIds[brand];
    try {
      const [me,entry]=await Promise.all([read('',signal),read('/workbench-task-entry?brand_id='+brandId+'&application_id='+app,signal)]);
      if (!valid() || signal.aborted || me?.employee_id!==employeeId || me.status!=='ACTIVE' ||
          entry?.brand_id!==brandId || entry.application_id!==app || entry.module_id!=='P4' ||
          entry.reason!=='AVAILABLE' || entry.entry!=='ANF_HCO_REVIEW') return send('DESK_REQUIRED');
    } catch { return send('DESK_REQUIRED'); }
    let response;
    try {
      response=await chrome.runtime.sendMessage({kind:'preflight',requestId,brand,activityId});
    } catch { /* A disconnected bridge cannot confirm an activity. */ }
    if (!valid()) return send('DESK_REQUIRED');
    if (signal.aborted || response?.requestId!==requestId || response.brand!==brand || response.activityId!==activityId ||
        !['MATCH','BRAND_MISMATCH','TERMINATED','UNVERIFIED','LOGIN_REQUIRED','PIONEER_REQUIRED'].includes(response.code)) {
      return send('UNVERIFIED');
    }
    send(response.code);
  }

  async function accept(message) {
    const {brand, activityId, preparation_id, preview_sha256} = message;
    if (!brands.includes(brand) || typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId) ||
        typeof preparation_id !== 'string' || !/^[\w-]{1,128}$/.test(preparation_id) ||
        typeof preview_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(preview_sha256)) return false;
    try {
      const binding = {brand, activity_id:activityId, preparation_id, preview_sha256};
      const response = await chrome.runtime.sendMessage({kind:'start', binding});
      return response?.ok === true;
    } catch {
      return false;
    }
  }

  window.addEventListener('message', async event => {
    if (heartbeat === undefined || event.source !== window || event.origin !== origin) return;
    const message = event.data;
    if (message?.type==='OPS_BAPE_CLOSURE_CHECK_V1' && Object.keys(message).length===3)
      return bapeClosure(message.task_id,message.execution_id);
    if (message?.type==='ops-rapido-promotion') return promotion(message);
    if (message?.type === 'OPS_ANF_RPC_RESULT_V2') {
      const finish = pending.get(message.id);
      if (!finish || typeof message.ok !== 'boolean') return;
      const result = {ok:message.ok};
      if (message.ok && message.job && typeof message.job === 'object' && !Array.isArray(message.job)) {
        result.job = message.job;
      }
      if (Number.isInteger(message.status)) result.status = message.status;
      finish(result);
      return;
    }
    const requestId = message?.requestId;
    if (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId)) return;
    if (message.type==='OPS_BAPE_SETUP_V1' && Object.keys(message).length===2) {
      await bapeSetup(requestId);
    } else if (message.type === 'OPS_ANF_PREFLIGHT_V2') {
      await preflight(message);
    } else if (message.type === 'OPS_ANF_PING_V2') {
      post({type:'OPS_ANF_READY_V2', requestId, version:chrome.runtime.getManifest().version});
    } else if (message.type === 'OPS_ANF_JOB_V2') {
      const ok = await accept(message);
      if (heartbeat !== undefined) post({type:'OPS_ANF_JOB_ACK_V2', requestId, ok});
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (heartbeat === undefined || sender?.id !== chrome.runtime.id || sender.tab) return;
    if (message?.kind==='bape-availability') {
      bapeAvailability().then(respond,()=>respond({failure:'unknown'}));
      return true;
    }
    if (message?.kind==='rapido-promotion-live') {
      respond({ok:promotions.get(message.task_id)?.()===true});
      return;
    }
    if (message?.kind === 'history') {
      post({type:'OPS_ANF_HISTORY', brand:brands.includes(message.brand) ? message.brand : null});
      respond({ok:true});
      return;
    }
    const probe = message?.kind === 'available';
    if (!probe && (message?.kind !== 'rpc' || !operations.includes(message.op) || !brands.includes(message.brand) ||
        !message.body || typeof message.body !== 'object' || Array.isArray(message.body))) return;
    const {op, brand, body} = message;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2,'0')).join('');
    function finish(reply) {
      if (!pending.delete(id)) return;
      clearTimeout(timeout);
      respond(probe ? {ok:reply.ok} : reply);
    }
    const timeout = setTimeout(() => finish({ok:false}), probe ? 1500 : 65000);
    pending.set(id, finish);
    try {
      post(probe ? {type:'OPS_ANF_PROBE_V2', id} : {type:'OPS_ANF_RPC_V2', id, op, brand, body});
    } catch {
      finish({ok:false});
    }
    return true;
  });
  start();
})();
