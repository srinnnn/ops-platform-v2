import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {registrationFor} from '../../../functions/p4/tools/rapido/promotion/registration.mjs';

const brand = '842552234f8c9496f6c55ba2359ae221';
const keys = (obj,fields) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).sort().join() === fields.split(' ').sort().join();
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 160;
const resultKeys = 'source captured_at coverage outcome rule_id name starts_at ends_at kind tiers scope '+
  'selected_count unique_codes rapido_titles beanpole_titles checks';

// The local workstation reads only a pinned P4 summary. It has no connection
// to the operator's browser, merchant, raw captures or configuration worker.
function publicReport(data) {
  const report = data?.report;
  if (!keys(data,'report digests requests') || !keys(report,resultKeys) ||
      registrationFor(report)?.coverage !== report.coverage ||
      report.source !== 'MERCHANT_READ_ONLY' || report.outcome !== 'UNKNOWN' ||
      !['RAPIDO_BEANPOLE','UNCONFIRMED'].includes(report.coverage) ||
      !['rule_id','name','starts_at','ends_at','captured_at','kind','scope'].every(k=>text(report[k])) ||
      !['selected_count','unique_codes','rapido_titles','beanpole_titles'].every(k=>Number.isSafeInteger(report[k])) ||
      !Array.isArray(report.tiers) || !report.tiers.length ||
      !report.tiers.every(t=>keys(t,'threshold value') && text(t.threshold) && text(t.value)) ||
      !Array.isArray(report.checks) || report.checks.length !== 10 ||
      !report.checks.every(c=>keys(c,'label expected actual matched') && text(c.label) &&
        text(c.expected) && text(c.actual) && c.matched === (c.expected === c.actual))) return null;
  const steps = report.scope === 'SELECTED' ? ['GET edit','POST goods_query','GET edit'] :
    report.scope === 'ALL' ? ['GET edit','GET edit'] : [];
  if (!steps.length || !Array.isArray(data.requests) || data.requests.length !== steps.length ||
      !steps.every((name,i)=>data.requests[i]?.status === 200 &&
        data.requests[i].method+' '+data.requests[i].action === name) ||
      !keys(data.digests,'before after selection') || !Object.values(data.digests).every(x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x)) ||
      data.digests.before !== data.digests.after) return null;
  return report;
}

export function observationHandler(path, sha256) {
  if (!isAbsolute(path) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('请指定已核验的本地复查报告和摘要。');
  return async (req,res,url,json,{getAccess,origin,csrf})=>{
    if (url.pathname !== '/api/p4/v1/rapido/promotion-observation') return false;
    const {session} = getAccess(brand);
    const authorized = () => {
      const access = getAccess(brand);
      return access.session === session && !access.signedOut && !access.denied && !access.isAdmin &&
        access.apps.some(a=>a.active && a.application_id === 'p4-rapido-review' && a.module_id === 'P4' &&
          a.actions.includes('view') && a.promotion_observation === true && !a.promotion_simulation);
    };
    const fail = status => {
      if (!res.destroyed && !res.writableEnded) json({error:{code:status===503?'REPORT_UNAVAILABLE':'REQUEST_REFUSED'}},status);
      return true;
    };
    if (!authorized() || req.headers.origin !== origin || req.headers['x-csrf-token'] !== csrf)
      return fail(getAccess(brand).signedOut ? 401 : 403);
    if (url.search || req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return fail(400);
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk.toString('utf8');
        if (body.length > 2) return fail(400);
      }
      if (body !== '{}') return fail(400);
      if (!authorized()) return fail(403);
      const bytes = await readFile(path);
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) return fail(503);
      const report = publicReport(JSON.parse(bytes.toString('utf8')));
      if (!report) return fail(503);
      if (!authorized()) return fail(403);
      if (!res.destroyed && !res.writableEnded) json(report,200);
    } catch {return fail(503);}
    return true;
  };
}
