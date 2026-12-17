import {jobRequest} from './anfBrowserJobs';
import {ApiError} from './core';

type Operation = Parameters<typeof jobRequest>[1];
type Body = Parameters<typeof jobRequest>[2];
const hexId = /^[a-f0-9]{32}$/;
const binding = ['preparation_id', 'preview_sha256', 'activity_id', 'claim_id'];
const stages = ['CHECK_LOGIN', 'LOGIN_REQUIRED', 'SHOP', 'ACTIVITY', 'READ', 'VERIFY'];

function validBody(op: Operation, body: unknown): body is Body {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (typeof b.preparation_id !== 'string' || !/^[\w-]{1,128}$/.test(b.preparation_id) ||
      typeof b.preview_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(b.preview_sha256) ||
      typeof b.activity_id !== 'string' || !/^P[0-9]{1,79}$/.test(b.activity_id)) return false;
  if ((op !== 'get' || b.claim_id !== undefined) &&
      (typeof b.claim_id !== 'string' || !hexId.test(b.claim_id))) return false;
  const fields = Object.keys(b);
  switch (op) {
    case 'get':
    case 'claim':
      return fields.every(k => binding.includes(k));
    case 'progress':
    case 'fail':
      return fields.every(k => binding.includes(k) || ['stage', 'read', 'total'].includes(k)) &&
        (op === 'fail' ? b.stage === 'FAILED' : typeof b.stage === 'string' && stages.includes(b.stage)) &&
        ((b.read === undefined && b.total === undefined) ||
          (typeof b.read === 'number' && typeof b.total === 'number' && Number.isInteger(b.read) &&
           Number.isInteger(b.total) && b.read >= 0 && b.read <= b.total && b.total <= 100000));
    case 'finish':
      return fields.every(k => binding.includes(k) || k === 'capture') &&
        !!b.capture && typeof b.capture === 'object' && !Array.isArray(b.capture);
    default:
      return false;
  }
}

export function installAnfTaskBridge() {
  const origin = window.location.origin;
  const controller = new AbortController();
  async function receive(event: MessageEvent) {
    if (window !== window.top || event.source !== window || event.origin !== origin) return;
    if (event.data?.type === 'OPS_ANF_HISTORY') {
      const {pathname,search} = window.location;
      if (!['/workspace','/workspace/workbench-p4','/workspace/history'].includes(pathname) ||
          document.querySelector('dialog[open], [role="dialog"], form, [contenteditable=true]')) return;
      const brand = event.data.brand;
      const id = brand === 'ANF' ? 'e4df136a99874a164cf5910e8f8921c9' :
        brand === 'HCO' ? 'ac21743329a6a4f80f7be4438c19c5ef' : new URLSearchParams(search).get('brand_id');
      const url = '/workspace/history' + (id ? '?' + new URLSearchParams({brand_id:id}) : '');
      if (url !== pathname + search) window.location.assign(url);
      return;
    }
    if (event.data?.type !== 'OPS_ANF_RPC_V2' && event.data?.type !== 'OPS_ANF_PROBE_V2') return;
    const {id, brand, op, body} = event.data;
    if (typeof id !== 'string' || !hexId.test(id)) return;
    const reply = (value: object) => {
      if (!controller.signal.aborted) window.postMessage({type: 'OPS_ANF_RPC_RESULT_V2', id, ...value}, origin);
    };
    if (event.data.type === 'OPS_ANF_PROBE_V2') {
      reply({ok: true});
      return;
    }
    if ((brand !== 'ANF' && brand !== 'HCO') || !validBody(op, body)) {
      reply({ok: false, status: 400});
      return;
    }
    try {
      const result = await jobRequest(brand, op, body, controller.signal);
      const {preparation_id, preview_sha256, activity_id, status, stage, read, total} = result;
      reply({ok: true, job: {brand, preparation_id, preview_sha256, activity_id, status, stage, read, total,
        ...(op === 'get' && result.scheduled_for ? {scheduled_for:result.scheduled_for} : {}),
        ...(op === 'claim' ? {claim_id: result.claim_id} : {})}});
    } catch (error) {
      reply({ok: false, status: error instanceof ApiError ? error.status : 0});
    }
  }
  window.addEventListener('message', receive, {signal: controller.signal});
  return () => controller.abort();
}
