const origin = 'https://rscsiyu-sit.baozun.com';
const api = origin + '/api/core/v1/';
const registration = /^opsr\.([a-f0-9]{32})\.[A-Za-z0-9_-]{43}$/;
const legacy = /^opsd\.([a-f0-9]{32})\.[A-Za-z0-9_-]{43}$/;
const short = /^opsd\.([a-f0-9]{32})\.([1-9][0-9]{0,11})\.[A-Za-z0-9_-]{43}$/;
const id = /^[A-Za-z0-9_-]{1,128}$/;
const normal = ['REGISTERED', 'READY', 'BUSY', 'OFFLINE'];
const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const valid = condition => { if (!condition) throw Error(); };
const exact = (value, fields) => valid(value && typeof value === 'object' &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));
const timestamp = text => {
  valid(typeof text === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text));
  const value = Date.parse(text);
  valid(Number.isFinite(value));
  return value;
};

function validateBinding(value, now) {
  exact(value, ['device_bearer', 'origin', 'employee_id', 'resource_id', 'resource_generation', 'expires_at']);
  const expires = timestamp(value.expires_at);
  valid(value.origin === origin && [value.resource_id, value.employee_id].every(x => typeof x === 'string' && id.test(x)) &&
    Number.isSafeInteger(value.resource_generation) && value.resource_generation >= 1 &&
    typeof value.device_bearer === 'string' && (registration.test(value.device_bearer) || legacy.test(value.device_bearer)) &&
    expires > now && expires <= now + 30 * 86400000);
}

function verifyResource(value, binding) {
  valid(value.resource_id === binding.resource_id && value.resource_generation === binding.resource_generation &&
    Number.isSafeInteger(value.revision) && value.revision > 0);
}

class Denied extends Error {}
class Waiting extends Error {}

// Only the service worker receives credentials. Popup messages carry actions,
// never URLs, request bodies, arbitrary headers or returned device identities.
export function connection({ coupon, clearance, clearanceSource, enableBape=false, forgetSites, store, openTab, schedule, version, request = fetch, now = Date.now,
  gate = { readers: new Set(), changing: false } }) {
  let activeJob, access, last, employee, queue = Promise.resolve(), offset = 0;
  const ownerOf=record=>record?.binding?.employee_id ?? record?.approver;
  const mismatch=(record,person=employee)=>Boolean(person && ownerOf(record) && ownerOf(record)!==person);
  const hidden=record=>mismatch(record) || (record?.switched && !employee);
  const switched=()=>({state:'switched',mode:'switched'});
  const stopping=new Set();
  const serverNow = () => now() + offset;

  // Diagnostics never run a connection action, wake a paused registration,
  // refresh a credential or wait behind an in-flight merchant operation.
  async function bapeState({person, items, permission, failure, requestId}) {
    const record=await store.load();
    if (failure==='denied' && !record?.binding) return 'denied';
    if (!record) return 'unregistered';
    if (mismatch(record,person)) return 'switched';
    if (record.mode==='approving') return record.redeemPending ? 'unknown' : 'approval';
    const binding=record.binding;
    if (!binding) return record.mode==='denied'?'denied':'unknown';
    const time=now()+(record.offset??0);
    if (timestamp(binding.expires_at)<=time) return 'expired';
    validateBinding(binding,time);
    const key=(registration.exec(binding.device_bearer) ?? legacy.exec(binding.device_bearer))[1];
    const local=person===binding.employee_id && items?.find(item=>item.binding_id===key &&
      item.resource_id===binding.resource_id && item.resource_generation===binding.resource_generation && item.expires>time);
    // The server can still list a recently paused browser until its last poll expires.
    // Only veto that exact row. Never expose a persistent device identifier to the page.
    async function unavailable(state) {
      if (!requestId || person!==binding.employee_id) return state;
      const value=[requestId,key,binding.resource_id,binding.resource_generation].join(':');
      const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
      return {state,blocked:Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')};
    }
    if (hidden(record)) return unavailable('switched');
    if (failure==='denied' || record.mode==='denied') return unavailable('denied');
    if (record.mode==='revoking' || record.mode==='pauseUnconfirmed') return unavailable(record.mode);
    if (stopping.has(record.handle) || !['active','paused'].includes(record.mode)) return unavailable('unknown');
    if (record.version!==version) return unavailable('upgrade');
    if (record.mode==='paused') return unavailable('paused');
    if (record.switched) return unavailable('switched');
    if (record.bapeJob?.task_id || record.job?.bape) return unavailable('busy');
    if (record.bapeDenied || last?.state==='restricted') return unavailable('denied');
    if (permission===false) return unavailable('permission');
    if (permission!==true) return unavailable('unknown');
    if (failure==='offline' || last?.state==='offline') return unavailable('offline');
    if (!person || failure || !Array.isArray(items) || record.bapeJob ||
        record.job?.phase==='poll' && !record.rapidoPoll) return 'unknown';
    return local?'ready':unavailable('offline');
  }

  async function send(path, body, bearer, limit=65536, signal) {
    const url = api + path;
    const response = await request(url, {
      method: body ? 'POST' : 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
      headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }),
        ...(bearer && { Authorization: 'Bearer ' + bearer }) },
      body: body ? JSON.stringify(body) : undefined
    });
    valid(response.url === url && !response.redirected);
    if ([401, 403, 410].includes(response.status)) {
      access = undefined;
      // On an expired short credential, verify the registration on the next
      // alarm. Never repeat the interrupted operation in this request.
      if (response.status === 401 && short.test(bearer)) throw Error();
      throw new Denied();
    }
    const raw = await response.text();
    valid(raw.length <= limit);
    const data = JSON.parse(raw);
    if (path === 'device-bindings/redeem' && response.status === 404 &&
        data?.error?.code === 'DEVICE_BINDING_NOT_READY') throw new Waiting();
    valid(response.status === 200);
    if (path === 'device-bindings/redeem' || path === 'device-bindings/refresh')
      offset = timestamp(response.headers.get('X-Device-Time')) - now();
    return data;
  }

  async function credential(binding) {
    validateBinding(binding, serverNow());
    const token = binding.device_bearer;
    const match = registration.exec(token);
    if (!match) return token;
    const owner = JSON.stringify(binding);
    if (access?.owner === owner && serverNow() + 30000 < access.expires &&
        performance.now() + 30000 < access.deadline) return access.token;
    access = undefined;
    const grant = await send('device-bindings/refresh', { refresh_token: token });
    exact(grant, ['device_bearer', 'expires_at']);
    const fields = typeof grant.device_bearer === 'string' && short.exec(grant.device_bearer);
    const expires = timestamp(grant.expires_at);
    const ttl = expires - serverNow();
    valid(fields && fields[1] === match[1] && Number(fields[2]) * 1000 === expires &&
      ttl > 0 && ttl <= 900000 && expires <= timestamp(binding.expires_at));
    access = { owner, expires, deadline: performance.now() + ttl, token: grant.device_bearer };
    return grant.device_bearer;
  }

  async function run(action, handle) {
    let record = await store.load();
    if(action!=='snapshot')offset = record?.offset ?? 0;
    const save = async next => {
      await store.save(next);
      record = next;
    };
    const freeze=async()=>{
      access=last=undefined;
      const mode=record.mode==='active'
        ? (record.job || record.bapeJob || record.polling ? 'pauseUnconfirmed' : 'paused') : record.mode;
      if(!record.switched || record.mode!==mode){
        gate.detach?.();
        gate.notify?.();
        await save({...record,mode,switched:true,handle:crypto.randomUUID()});
      }
      await schedule(false);
      return switched();
    };
    const view = state => {
      if(hidden(record))return switched();
      // The popup has one detail line. Keep the status, brand and suffix
      // together, prioritising actions that need the operator.
      const tasks=[record?.job,record?.bapeJob].filter(Boolean);
      const job=(last?.failed&&record?.[last.failed]) ?? tasks.find(item=>item.phase==='login') ??
        tasks.find(item=>item.phase==='review') ?? tasks.find(item=>item.task_id) ?? tasks[0];
      const denied=record?.rapidoDenied||record?.bapeDenied;
      return { state,
      // Portal identifies a registration by binding_id. Resource IDs are distinct.
      deviceTail:(registration.exec(record?.binding?.device_bearer) ??
        legacy.exec(record?.binding?.device_bearer))?.[1].slice(-6),
      taskTail:record?.mode==='active'?job?.task_id?.slice(-8):undefined,
      started:record?.mode==='active'?job?.started:undefined,
      reviewed: record?.mode==='active' && job?.phase==='review' ? job.reviewed : undefined,
      ...(record?.mode==='active' && (job ? job.bape || job===record.bapeJob : !denied && record.doneBape)?{bape:true}:{}),
      coupon: record?.mode==='active' ? job?.phase ?? (denied?'rapidoDenied':record.done) : undefined,
      mode: record?.mode ?? 'empty', name: record?.name,
      pending: record?.redeemPending === true, scheduled: registration.test(record?.binding?.device_bearer),
      expires: record?.binding?.expires_at, heartbeat: last?.heartbeat, handle: record?.handle };
    };
    // Core pins the original runtime version to its registration. Never
    // heartbeat as the previous build or replay its outstanding task.
    const outdated = () => record?.binding && record.version!==version &&
      ['active','paused'].includes(record.mode);
    const upgrade = async () => {
      access = last = undefined;
      await schedule(false);
      return {...view('upgrade'),mode:'upgrade',coupon:undefined,reviewed:undefined};
    };
    if(action==='owner'){
      if(mismatch(record,handle))return freeze();
      // Identity observations can never activate a registration or grant work.
      return view(record?.mode??'empty');
    }
    if(hidden(record))return action==='snapshot'?switched():freeze();
    if(record?.switched && ['tick','view'].includes(action))return view(record.mode);
    if(action==='snapshot'){
      if(record?.mode!=='active'||handle!==record.handle)return view(record?.mode??'empty');
      const t=now();
      return view(last?.state==='connected' && (t<last.seen || t-last.seen>=60000 ||
        performance.now()-last.monotonic>=60000 || t+(record.offset??0)>=timestamp(record.binding.expires_at))
        ? 'active' : last?.state??'active');
    }
    // This path is callable only by the worker, never by an options page with
    // an arbitrary URL or bearer. P3 Core re-authorizes the bound execution on
    // each request; the caller receives only a bounded status, not credentials.
    if(action==='clearance' || action==='clearance-source'){
      const trigger=handle;
      const isSource=action==='clearance-source', step=isSource?clearanceSource:clearance;
      const validID=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
      if (!step || !record?.binding || record.mode!=='active' || record.switched || outdated() ||
          !employee || employee!==record.binding.employee_id || record.job || record.bapeJob ||
          gate.changing || gate.readers.size || stopping.has(record.handle) ||
          !trigger || Object.keys(trigger).sort().join(',')!==(isSource?'brand_id,collection_id':'allow_claim,brand_id,execution_id,task_id') ||
          !isSource && typeof trigger.allow_claim!=='boolean' ||
          !(isSource?[trigger.brand_id,trigger.collection_id]:[trigger.brand_id,trigger.execution_id,trigger.task_id]).every(validID) ||
          !['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(trigger.brand_id))
        return {state:'unavailable'};
      const binding=record.binding, controller=new AbortController();
      activeJob={handle:record.handle,employee:binding.employee_id,controller,snapshot:()=>view('active')};
      gate.changing=true;
      const call=async(execution,operation,body)=>{
        controller.signal.throwIfAborted();
        valid(execution===trigger.execution_id && ['claim','renew','report','read'].includes(operation) &&
          (trigger.allow_claim || operation==='read') &&
          body && typeof body==='object' && !Array.isArray(body) && !hidden(record));
        const bearer=await credential(binding);
        controller.signal.throwIfAborted();
        const result=await send('automation/resources/'+binding.resource_id+'/clearance-session',
          {execution_id:execution,action:operation,body},bearer,2*1024*1024,controller.signal);
        controller.signal.throwIfAborted();
        valid(!hidden(record));
        return result;
      };
      const sourceCall=async(operation,snapshot)=>{
        controller.signal.throwIfAborted();
        valid(['claim','check','complete'].includes(operation) && (operation==='complete' ?
          snapshot && typeof snapshot==='object' && !Array.isArray(snapshot) : snapshot===undefined) && !hidden(record));
        const bearer=await credential(binding);
        controller.signal.throwIfAborted();
        const result=await send('automation/resources/'+binding.resource_id+'/clearance-source-collection',
          {brand_id:trigger.brand_id,collection_id:trigger.collection_id,action:operation,
            ...(operation==='complete'?{snapshot}:{})},bearer,2*1024*1024+4096,controller.signal);
        controller.signal.throwIfAborted();valid(!hidden(record));return result;
      };
      try {
        const result=await step({trigger,identity:{employee_id:binding.employee_id,resource_id:binding.resource_id,
          resource_generation:binding.resource_generation},request:isSource?sourceCall:call,signal:controller.signal,now:serverNow});
        return {state:['unavailable','unknown','completed','recovered'].includes(result?.state)?result.state:'unknown'};
      } finally {controller.abort();gate.changing=false;}
    }
    // A popup left open in another window cannot act on a replacement binding.
    if (!['view', 'tick'].includes(action) && handle !== record?.handle) return view(record?.mode ?? 'empty');
    const disable = async mode => {
      access = last = undefined;
      await save({ ...record, mode });
      await schedule(false);
      return view(mode);
    };
    // A change of operator and an in-flight, explicitly authorized preview
    // must never overlap. Ordinary device checks cannot authorize a preview.
    if (['connect', 'cancel', 'clear', 'revoke'].includes(action) ||
        (action !== 'view' && ['approving', 'revoking', 'clearing'].includes(record?.mode))) {
      if (gate.readers.size) return view('reading');
      gate.changing = true;
    }
    const clear = async result => {
      gate.clear?.();
      access = last = undefined;
      await schedule(false);
      if (result === 'revoked' && record.mode !== 'clearing') {
        // Keep a non-secret tombstone if the local delete fails after server confirmation.
        await save({ mode: 'clearing', handle: record.handle });
      }
      try {
        if(result!=='empty')await forgetSites?.();
        await store.clear();
      } catch {
        return view(result === 'revoked' ? 'clearing' : 'clearFailed');
      }
      record = undefined;
      return view(result);
    };
    if (record?.mode === 'clearing') return action === 'clear' ? clear('revoked') : view('clearing');
    if (record?.binding && !['denied', 'revoking'].includes(record.mode) &&
        timestamp(record.binding.expires_at) <= serverNow()) return disable('denied');
    if (outdated() && action!=='revoke') return upgrade();
    if (action === 'clear' && record?.mode === 'denied') return clear('cleared');
    if (action === 'cancel' && record?.mode === 'approving')
      return record.redeemPending ? view('uncertain') : clear('empty');
    if (action === 'connect' && (!record || record.mode === 'approving')) {
      if (record?.redeemPending) return view('uncertain');
      if (record?.mode !== 'approving') {
        gate.clear?.();
        const proof = base64(crypto.getRandomValues(new Uint8Array(32)));
        const handle = crypto.randomUUID();
        const name = 'Chrome 浏览器 ' + handle.slice(0, 6);
        await save({ mode: 'approving', proof, name, version, handle, approver:employee });
      }
      await schedule(true);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(record.proof));
      const query = new URLSearchParams({ device_challenge: base64(new Uint8Array(hash)), device_name: record.name,
        scheduled_reviews: '1', client: 'chrome' });
      await openTab(origin + '/downloads?' + query);
      return view('approving');
    }
    if (!record) {
      await schedule(false);
      return view('empty');
    }
    if (record.mode === 'denied') {
      await schedule(false);
      return view('denied');
    }
    if(record.mode==='pauseUnconfirmed' && !['pause','revoke'].includes(action))return view(record.mode);
    if (action === 'pause' && ['active','pauseUnconfirmed'].includes(record.mode)) {
      // Stop locally even if the server does not acknowledge the pause.
      const confirm=Boolean(coupon && (record.polling || record.job || record.bapeJob));
      await disable(confirm?'pauseUnconfirmed':'paused');
      if (confirm) {
        try {
          const token=await credential(record.binding);
          const reply=await send('automation/resources/'+record.binding.resource_id+'/review-starts',{enabled:false},token);
          valid(reply.available===false);
          await save({...record,mode:'paused',polling:false});
        } catch { return view('pauseUnconfirmed'); }
      }
      return view('paused');
    }
    if (action === 'resume' && record.mode === 'paused') await save({ ...record, mode: 'active', switched:false });
    if(action==='tick' && record.mode==='active'){
      activeJob={handle:record.handle,employee:ownerOf(record),controller:new AbortController(),snapshot:()=>view(last?.state??'active')};
      if(stopping.has(record.handle))return view(record.mode);
    }
    const checking = record.mode === 'revoking' && action === 'check';
    const revoking = ['active', 'paused', 'pauseUnconfirmed'].includes(record.mode) && action === 'revoke';
    if (revoking) await save({ ...record, mode: 'revoking' });
    const online = ['approving', 'active'].includes(record.mode);
    await schedule(online);
    if (!online && !revoking && !checking) return view(record.mode);
    if (action === 'view') {
      if (last?.state === 'connected' && (now() < last.seen || now() - last.seen >= 60000 ||
          performance.now() - last.monotonic >= 60000 || serverNow() >= timestamp(record.binding.expires_at)))
        return view('active');
      return view(record.redeemPending ? 'uncertain' : last?.state ?? record.mode);
    }

    try {
      if (record.mode === 'approving') {
        if (!record.redeemPending) await save({ ...record, version, redeemPending: true });
        const binding = await send('device-bindings/redeem', { code_verifier: record.proof,
          runtime_version: record.version, scheduled_reviews: true, client: 'chrome' });
        validateBinding(binding, serverNow());
        gate.clear?.();
        access = last = undefined;
        await save({ mode: 'active', binding, offset, name: record.name, version: record.version, handle: record.handle });
        gate.changing = false;
        if (outdated()) return upgrade();
      }
      if(hidden(record))return freeze();
      const { binding } = record;
      if (checking) {
        const result = await send('device-bindings/revocation-status', { registration_token: binding.device_bearer });
        exact(result, ['revoked']);
        if (result.revoked === false) return disable('paused');
        valid(result.revoked === true);
        return clear('revoked');
      }
      const bearer = await credential(binding);
      if(hidden(record))return freeze();
      const path = 'automation/resources/' + binding.resource_id;
      if (revoking) {
        const result = await send(path + '/device-revocation', { resource_generation: binding.resource_generation }, bearer);
        exact(result, ['revoked']);
        valid(result.revoked === true);
        return clear('revoked');
      }
      const status = await send(path, undefined, bearer);
      if(hidden(record))return freeze();
      verifyResource(status, binding);
      valid(status.resource_kind === 'EMPLOYEE_AGENT' && status.runtime_version === record.version &&
        Array.isArray(status.capabilities) && status.capabilities.length === 2 &&
        status.capabilities.includes('device.heartbeat') && status.capabilities.includes('device.status'));
      if (status.state === 'REVOKED') return disable('denied');
      if (status.state === 'QUARANTINED') {
        last = { ...last, state: 'restricted' };
        return view(last.state);
      }
      valid(normal.includes(status.state));
      const heart = await send(path + '/heartbeats', { resource_generation: binding.resource_generation,
        expected_revision: status.revision, runtime_version: record.version, event_id: crypto.randomUUID(),
        observed_at: new Date(serverNow()).toISOString() }, bearer);
      if(hidden(record))return freeze();
      verifyResource(heart, binding);
      valid(heart.revision === status.revision + 1 && ['READY', 'BUSY', 'OFFLINE'].includes(heart.state));
      timestamp(heart.received_at);
      last = { state: heart.state === 'OFFLINE' ? 'offline' : 'connected', heartbeat: heart.received_at, seen: now(), monotonic: performance.now() };
      if(coupon && ['tick','check'].includes(action) && !stopping.has(record.handle) &&
        last.state==='connected' && !gate.changing){
        const controller=activeJob?.controller??new AbortController();
        activeJob={handle:record.handle,employee:ownerOf(record),controller, snapshot:()=>view(last.state)};
        if(enableBape && record.job?.bape){
          valid(!record.bapeJob);
          await save({...record,bapeJob:record.job,job:null});
        }
        // A pre-upgrade unanswered combined poll must retain its original
        // challenge and scope until Core tells us which brand owns the offer.
        const combined=enableBape && record.job?.phase==='poll' && !record.job.task_id && !record.rapidoPoll;
        const split=enableBape && !combined;
        const lanes=split?['rapido','bape']:[undefined];
        const running=new Map(), failures=new Set(), wasPolling=record.polling;
        const readerBusy=Symbol();
        // Both independent steps write to one encrypted snapshot. Merge at
        // commit time so a late acknowledgement cannot erase the other job.
        let writes=Promise.resolve();
        const change=patch=>{
          const saved=writes.then(()=>save({...record,...patch()}));
          writes=saved.catch(()=>{});
          return saved;
        };
        function advance(onlyBrand,renewing){
          const bape=onlyBrand==='bape',field=bape?'bapeJob':'job',denial=bape?'bapeDenied':'rapidoDenied';
          const job=record[field], denied=record[denial]&&!job;
          const checkOnly=action==='check' && denied && heart.state==='READY';
          if(running.has(field)||controller.signal.aborted||hidden(record)||stopping.has(record.handle)||
            serverNow()>=timestamp(binding.expires_at)||renewing&&!job?.assignment||
            !checkOnly&&(action!=='tick'||denied||!job&&heart.state!=='READY')||
            !bape&&gate.readers.size&&!job?.closed&&job?.phase!=='login')return;
          if(!split)gate.changing=!job?.closed&&!gate.readers.size;
          const persist=next=>change(()=>{
            if(split&&next?.task_id)valid(Boolean(next.bape)===bape);
            // Slow empty polls must not hold up Pioneer. If an activity
            // started during the poll, defer Rapido before any page opens.
            if(onlyBrand==='rapido'&&next?.phase==='reading'){
              if(gate.readers.size)throw readerBusy;
              gate.changing=true;
            }
            if(onlyBrand==='rapido'&&next?.closed)gate.changing=false;
            return {[field]:next,[denial]:false,polling:true,
              ...(onlyBrand==='rapido'?{rapidoPoll:next?.phase==='poll'}:{}),
              ...(next?.task_id?{done:undefined,doneBape:Boolean(next.bape)}:{})};
          });
          async function step(){
            if(split&&job?.task_id)valid(Boolean(job.bape)===bape);
            const result=await coupon({binding,bearer,job,now:serverNow,signal:controller.signal,checkOnly,
              deferRead:gate.readers.size>0 && job?.phase==='login',onlyBrand,
              onBape:()=>{if(!split)gate.changing=false;},persist});
            if(result==='rapidoDenied'){
              await change(()=>{
                const probe=record[field];
                valid(heart.state==='READY'&&!job&&probe?.phase==='poll'&&!probe.task_id&&
                  !probe.execution_id&&!probe.claim&&!controller.signal.aborted);
                return {[field]:undefined,[denial]:true,...(!split?{polling:wasPolling}:{})};
              });
            }
            if(['completed','unclaimed','noExport','exportRejected'].includes(result))
              await change(()=>({done:result,doneBape:split?bape:record.doneBape}));
          }
          failures.delete(field);
          const task=step().catch(async error=>{
            if(error===readerBusy)return;
            failures.add(field);
            // If the disk itself is unavailable, keep the previous reading
            // marker. Recovery treats it as uncertain and never reads twice.
            if(record[field]?.phase==='reading')
              await change(()=>({[field]:{...record[field],phase:'uncertain'}})).catch(()=>{});
          }).finally(()=>{
            running.delete(field);
            if(!bape)gate.changing=false;
          });
          running.set(field,task);
        }
        try{
          // During a long transfer, another alarm may renew an existing
          // assignment, never start a new claim on an old device heartbeat.
          if(split&&action==='tick')activeJob.renew=()=>lanes.forEach(brand=>advance(brand,true));
          lanes.forEach(brand=>advance(brand,false));
          while(running.size)await Promise.race(running.values());
          if(failures.size){
            const failed=[...failures].find(field=>record[field]?.task_id)??[...failures][0];
            last={...last,failed,state:record[failed]?.task_id?'taskUnconfirmed':'pollUnconfirmed'};
          }
        }finally{
          activeJob=undefined;
          gate.changing=false;
        }
      }
      return view(last.state);
    } catch (error) {
      if (error instanceof Waiting) {
        await save({ ...record, redeemPending: false });
        last = undefined;
        return view('approving');
      }
      if (record.mode === 'revoking') return view('revoking');
      if (error instanceof Denied) return disable('denied');
      if (record.redeemPending) return view('uncertain');
      last = { ...last, state: 'offline' };
      return view('offline');
    }
  }

  return (action, handle) => {
    if(action==='abort-active') { activeJob?.controller.abort(); return Promise.resolve({state:'stopped'}); }
    if (enableBape && action==='bape-setup') return bapeState(handle).catch(()=>'unknown');
    if(['clearance','clearance-source'].includes(action) && activeJob) return Promise.resolve({state:'unavailable'});
    if(action==='owner'){
      valid(typeof handle==='string' && id.test(handle));
      const changed=employee && employee!==handle;
      employee=handle;
      if(changed || activeJob?.employee && activeJob.employee!==employee){
        // Abort now, before waiting for the current network operation to settle.
        gate.detach?.();
        gate.notify?.();
        if(activeJob?.employee!==employee)activeJob?.controller.abort();
      }
    }
    if(activeJob && (action==='view'||action==='check'||action==='tick')){
      if(action==='tick')activeJob.renew?.();
      return Promise.resolve(activeJob.snapshot());
    }
    if(action==='view' && coupon){
      return store.load().then(record=>{
        if(record?.mode!=='active' || record.version!==version ||
          now()+(record.offset??0)>=timestamp(record.binding.expires_at)) return queue.then(()=>run('view',handle));
        return activeJob?.snapshot()??run('snapshot',record.handle);
      }).catch(()=>({state:'unavailable',mode:'unknown'}));
    }
    const stop=handle && ['pause','revoke'].includes(action);
    if(stop)stopping.add(handle);
    if(activeJob && handle===activeJob.handle && ['pause','revoke'].includes(action))
      activeJob.controller.abort();
    queue = queue.then(() => run(action, handle))
      .catch(() => ({ state: 'unavailable', mode: 'unknown' }))
      .finally(() => { activeJob=undefined; if(stop)stopping.delete(handle); gate.changing = false; });
    return queue;
  };
}
