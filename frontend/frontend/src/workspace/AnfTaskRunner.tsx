import React, {useEffect, useState} from 'react';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {jobRequest, type Job} from '../api/anfBrowserJobs';
import {JobProgress, JobResult} from './AnfJobHistory';
import './AnfBrowserComparison.css';

export default function AnfTaskRunner({unified=false}:{unified?:boolean}) {
  const [job, setJob] = useState<Job>();
  const [message, setMessage] = useState('正在连接活动商品核对插件。');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    const origin = location.origin;
    let extensionId:string|undefined;
    const send = (kind:'identify'|'start'|'stop') => window.postMessage({
      type:'OPS_ANF_WORKER',kind,...(extensionId ? {extensionId} : {}),...(kind==='start'?{claim_id:claim}:{})
    }, origin);
    let current:Job|undefined, claiming = false, closed = false;
    let claim = '', lastRead = 0, lastUpdate = 0, lastStage = '';
    let writes = Promise.resolve();
    function binding(j: Job) {
      return {preparation_id:j.preparation_id,preview_sha256:j.preview_sha256,activity_id:j.activity_id};
    }
    function sync(j:Job,numbers:object) {
      lastUpdate = Date.now();
      writes = writes.then(async()=>{
        if (signal.aborted) return;
        await jobRequest(j.brand,'progress',{...binding(j),claim_id:claim,stage:j.stage,...numbers},signal);
      }).catch(()=>{ if (!closed && !signal.aborted) void complete(undefined,'进度未能同步，采集已停止。'); });
    }
    const heartbeat = window.setInterval(()=>{
      if (!closed && current && claim && Date.now()-lastUpdate >= 15000) sync(current,{});
    },20000);
    function identify() {
      if (closed || claiming || signal.aborted) return;
      // The page can mount before Chrome injects the document_idle listener.
      identifyTimer = window.setTimeout(identify,1000);
      send('identify');
    }
    function stop() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(identifyTimer);
      clearTimeout(timeout);
      window.removeEventListener('message',receive);
      if (claiming && (!unified || extensionId)) send('stop');
    }
    async function complete(capture?:unknown, reason?:string) {
      if (closed) return;
      stop();
      const j = current;
      if (!j || !claim) { setMessage(reason || '未能接收任务，请回到复查工作台查看。'); return; }
      setMessage(capture ? '正在回传并核对原表。' : '正在确认中断状态。');
      await writes;
      if (signal.aborted) return;
      let saved:Job|undefined;
      try {
        saved = await jobRequest(j.brand, capture?'finish':'fail',
          {...binding(j),claim_id:claim,...(capture?{capture}:{stage:'FAILED'})},signal);
      } catch {
        // An interrupted POST may have committed. Only read it back, never send it twice.
        if (!signal.aborted) saved = await jobRequest(j.brand,'get',binding(j),signal).catch(()=>undefined);
      }
      if (signal.aborted) return;
      if (saved) setJob(saved);
      setMessage(saved?.status==='COMPLETED' ? '核对结果已保存在复查工作台。' :
        saved?.status==='FAILED' ? reason || '采集未完成，请重新核对。' :
        '结果待确认，请回到复查工作台查看任务状态，暂勿重复创建。');
    }
    async function receive(event:MessageEvent) {
      if (closed || signal.aborted || event.source!==window || event.origin!==origin ||
          event.data?.type!=='OPS_ANF_WORKER_REPLY') return;
      const {data,extensionId:sourceId}=event.data;
      if (!data || typeof data!=='object') return;
      if (unified) {
        if (typeof sourceId!=='string' || !/^[a-p]{32}$/.test(sourceId) ||
            (extensionId ? sourceId!==extensionId : data.kind!=='binding')) return;
      } else if (sourceId!==undefined) return;
      if (data.kind==='binding' && !claiming) {
        const {brand,activityId,preparation_id,preview_sha256}=data;
        if (!['HCO','ANF'].includes(brand) || typeof activityId!=='string' || !/^P[0-9]{1,79}$/.test(activityId) ||
            typeof preview_sha256!=='string' || !/^[a-f0-9]{64}$/.test(preview_sha256) ||
            typeof preparation_id!=='string' || !/^[\w-]{1,128}$/.test(preparation_id)) return;
        extensionId = sourceId;
        claiming = true;
        clearTimeout(identifyTimer);
        clearTimeout(timeout);
        const body = {activity_id:activityId,preparation_id,preview_sha256};
        try {
          const queued = await jobRequest(brand,'get',body,signal);
          if (closed || signal.aborted) return;
          if (queued.status!=='QUEUED') { stop(); setJob(queued); setMessage('任务已处理，请从复查工作台查看。'); return; }
          const id = crypto.randomUUID().replaceAll('-','');
          const attempt = {...body,claim_id:id};
          let received:Job;
          try {
            const {claim_id,...reply} = await jobRequest(brand,'claim',attempt,signal);
            if (claim_id!==id) throw Error();
            received = reply;
          } catch {
            // A lost confirmation can only be recovered by this same claimant.
            received = await jobRequest(brand,'get',attempt,signal);
            if (received.status!=='RUNNING') throw Error();
          }
          if (closed || signal.aborted) return;
          claim = id;
          current = received;
          setJob(received);
          clearTimeout(timeout);
          timeout = window.setTimeout(()=>void complete(undefined,'等待操作超时，采集已停止。'),18*60000);
          setMessage('插件已接单，可以关闭原建单页。请保留此页和先锋。');
          send('start');
        } catch { if (!signal.aborted) void complete(undefined,'未确认接单，请回到复查工作台查看。'); }
        return;
      }
      const note = typeof data.message==='string' ? data.message.slice(0,150) : '';
      if (data.kind==='result') {
        void complete(data.ok===true ? data.capture : undefined,note);
        return;
      }
      if (data.kind!=='progress' || !current || !claim) return;
      const counts = /^已读取商品 (\d+) \/ (\d+) 条/.exec(note);
      const stage:Job['stage'] = ['CHECK_LOGIN','LOGIN_REQUIRED','SHOP','ACTIVITY'].includes(data.stage)
        ? data.stage : /复核|重新读取/.test(note) ? 'VERIFY' : 'READ';
      const j = current;
      const read = counts ? Number(counts[1]) : j.read;
      const total = counts ? Number(counts[2]) : j.total;
      if (read > total || total > 100000) return;
      current = {...j,stage,read,total};
      setJob(current);
      setMessage(note);
      if (lastStage===stage && (!counts || Date.now()-lastUpdate < 5000 && read!==total)) return;
      lastStage = stage;
      lastUpdate = Date.now();
      const numbers = counts && read>=lastRead ? {read,total} : {};
      lastRead = Math.max(lastRead,read);
      sync(current,numbers);
    }
    function expired() {
      controller.abort();
      stop();
      setJob(undefined);
      setMessage('登录已过期，请重新进入工作台查看任务。');
    }
    window.addEventListener('portal-auth-expired',expired);
    window.addEventListener('pagehide',expired);
    window.addEventListener('message',receive);
    let timeout=window.setTimeout(()=>void complete(undefined,'连接超时，请从工作台确认接单状态。'),30000);
    let identifyTimer=window.setTimeout(identify,0);
    return ()=>{
      window.removeEventListener('portal-auth-expired',expired);
      window.removeEventListener('pagehide',expired);
      controller.abort();
      stop();
    };
  },[unified]);
  return <>
    <DeskPageHeading title="活动商品核对" eyebrow="P4 · REVIEW WORKSPACE" subtitle={job ? job.task_name : '等待插件接单'}/>
    <section className="anf-browser-comparison" aria-label="插件任务">
      {job && <h3>{job.brand==='ANF'?'Abercrombie & Fitch':'Hollister'} · {job.activity_id}</h3>}
      {job && <JobProgress job={job}/>}
      <p role="status">{message}</p>
      {job?.result && <JobResult job={job}/>}
      <a href={'/workspace/workbench-p4'+(job?'?brand_id='+(job.brand==='HCO'?'ac21743329a6a4f80f7be4438c19c5ef':'e4df136a99874a164cf5910e8f8921c9'):'')} target="_blank" rel="noopener noreferrer">查看复查工作台</a>
    </section>
  </>;
}
