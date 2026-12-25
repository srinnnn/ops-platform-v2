export const origin = 'https://rscsiyu-sit.baozun.com';
const api = origin + '/api/core/v1/';
const registration = /^opsr\.([a-f0-9]{32})\.[A-Za-z0-9_-]{43}$/;
const legacy = /^opsd\.([a-f0-9]{32})\.[A-Za-z0-9_-]{43}$/;
const short = /^opsd\.([a-f0-9]{32})\.([1-9][0-9]{0,11})\.[A-Za-z0-9_-]{43}$/;
const id = /^[A-Za-z0-9_-]{1,128}$/;
export const validEmployee = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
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
  valid(value.origin === origin && validEmployee(value.employee_id) &&
    typeof value.resource_id === 'string' && id.test(value.resource_id) &&
    Number.isSafeInteger(value.resource_generation) && value.resource_generation >= 1 &&
    typeof value.device_bearer === 'string' && (registration.test(value.device_bearer) || legacy.test(value.device_bearer)) &&
    (now === undefined || (expires > now && expires <= now + 30 * 86400000)));
}

function verifyResource(value, binding) {
  valid(value.resource_id === binding.resource_id && value.resource_generation === binding.resource_generation &&
    Number.isSafeInteger(value.revision) && value.revision > 0);
}

class Denied extends Error {}
class Waiting extends Error {}

// Only snapshots written by this device-only package are eligible. In particular,
// a task journal must never be resumed, removed, or overwritten on upgrade.
const fields = new Set(['schema', 'mode', 'handle', 'name', 'version', 'approver', 'proof',
  'redeemPending', 'binding', 'offset', 'switched']);
function compatible(record) {
  if (record.schema !== 1 || typeof record.handle !== 'string' || !id.test(record.handle) ||
      Object.keys(record).some(field => !fields.has(field))) return false;
  if (record.mode === 'clearing') return Object.keys(record).length === 3;
  if (typeof record.name !== 'string' || !/^Chrome 浏览器 [a-f0-9]{6}$/.test(record.name)) return false;
  if (record.binding) {
    // Revocation-status remains available after expiry. Only validate structure here.
    try { validateBinding(record.binding); } catch { return false; }
    return !record.proof && Number.isFinite(record.offset) &&
      ['active', 'paused', 'revoking', 'denied'].includes(record.mode);
  }
  return ['approving', 'denied'].includes(record.mode) && typeof record.proof === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(record.proof);
}

// This module is internal to the worker. The extension never delegates HTTP
// requests, approval or device credentials to an options page or a content script.
export function connection({store, openTab, schedule, version, notify, request = fetch, now = Date.now}) {
  let access, last, employee, offset = 0, queue = Promise.resolve();
  const serverNow = () => now() + offset;
  const switched = () => ({state: 'switched', mode: 'switched'});
  const owner = record => record?.binding?.employee_id ?? record?.approver;

  async function send(path, body, bearer) {
    const url = api + path;
    const response = await request(url, {
      method: body ? 'POST' : 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000),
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
    valid(raw.length <= 65536);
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
    if (record && !compatible(record)) {
      await schedule(false);
      return {state: 'unavailable', mode: 'unknown'};
    }
    offset = record?.offset ?? 0;
    const save = async next => {
      await store.save(next);
      record = next;
    };
    const mismatch = person => Boolean(person && owner(record) && owner(record) !== person);
    const displaced = () => mismatch(employee) || (record?.switched && !employee);
    const freeze = async () => {
      access = last = undefined;
      if (!record.switched || record.mode === 'active') {
        notify?.();
        const mode = record.mode === 'active' ? 'paused' : record.mode;
        await save({...record, mode, switched: true, handle: crypto.randomUUID()});
      }
      await schedule(false);
      return switched();
    };
    const view = state => {
      if (displaced()) return switched();
      if (!record) return {state, mode: 'empty'};
      return {
        state, mode: record.mode, handle: record.handle, name: record.name,
        pending: record.redeemPending === true, scheduled: registration.test(record.binding?.device_bearer),
        expires: record.binding?.expires_at, heartbeat: last?.heartbeat
      };
    };

    // A page observation may only stop a connection. In particular a previous
    // operator returning to the workspace must explicitly resume a paused device.
    if (action === 'owner' && mismatch(handle)) return freeze();
    if (displaced()) return freeze();
    if (action === 'owner') {
      // The approval page can be the operator's first authenticated tab.
      if (record?.mode === 'approving' && !record.approver) await save({...record, approver: handle});
      return view(record?.mode ?? 'empty');
    }
    if (record?.switched && action === 'tick') return view(record.mode);
    if (!['view', 'tick'].includes(action) && handle !== record?.handle) return view(record?.mode ?? 'empty');

    const disable = async mode => {
      access = last = undefined;
      await save({...record, mode});
      await schedule(false);
      return view(mode);
    };
    const clear = async result => {
      access = last = undefined;
      await schedule(false);
      if (result === 'revoked' && record.mode !== 'clearing') {
        // A failed local deletion must not repeat a confirmed server operation.
        await save({schema: 1, mode: 'clearing', handle: record.handle});
      }
      try {
        await store.clear();
      } catch {
        return view(result === 'revoked' ? 'clearing' : 'clearFailed');
      }
      record = undefined;
      return view(result);
    };
    const outdated = () => record?.binding && record.version !== version &&
      ['active', 'paused'].includes(record.mode);
    const upgrade = async () => {
      access = last = undefined;
      await schedule(false);
      return displaced() ? switched() : {...view('upgrade'), mode: 'upgrade'};
    };

    if (record?.mode === 'clearing') return action === 'clear' ? clear('revoked') : view('clearing');
    if (record?.binding && !['denied', 'revoking'].includes(record.mode) &&
        timestamp(record.binding.expires_at) <= serverNow()) return disable('denied');
    if (outdated() && action !== 'revoke') return upgrade();
    if (action === 'clear' && record?.mode === 'denied') return clear('cleared');
    if (action === 'cancel' && record?.mode === 'approving')
      return record.redeemPending ? view('uncertain') : clear('empty');
    if (record?.mode === 'approving' && action === 'connect' && record.redeemPending) return view('uncertain');
    // Only an explicit action with the replacement handle can resume the original approval.
    if (record?.mode === 'approving' && record.switched && ['connect', 'check'].includes(action)) {
      if (!employee || employee !== record.approver) return switched();
      await save({...record, switched: false});
      if (displaced()) return freeze();
    }
    if (action === 'connect' && (!record || record.mode === 'approving')) {
      if (!record) {
        const proof = base64(crypto.getRandomValues(new Uint8Array(32)));
        const handle = crypto.randomUUID();
        const name = 'Chrome 浏览器 ' + handle.slice(0, 6);
        await save({schema: 1, mode: 'approving', proof, name, version, handle, approver: employee});
      }
      await schedule(true);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(record.proof));
      const query = new URLSearchParams({device_challenge: base64(new Uint8Array(hash)),
        device_name: record.name, scheduled_reviews: '1', client: 'chrome'});
      if (displaced()) return freeze();
      await openTab(origin + '/downloads?' + query);
      return view('approving');
    }
    if (!record || record.mode === 'denied') {
      await schedule(false);
      return view(record?.mode ?? 'empty');
    }
    if (action === 'pause' && record.mode === 'active') return disable('paused');
    if (action === 'resume') {
      if (record.mode !== 'paused') return view(record.mode);
      await save({...record, mode: 'active', switched: false});
    }

    if (!['check', 'tick', 'view', 'revoke', 'resume'].includes(action) ||
        (action === 'revoke' && !['active', 'paused'].includes(record.mode))) return view(record.mode);
    const checking = record.mode === 'revoking' && action === 'check';
    const revoking = ['active', 'paused'].includes(record.mode) && action === 'revoke';
    if (revoking) await save({...record, mode: 'revoking'});
    const online = ['approving', 'active'].includes(record.mode);
    await schedule(online && !record.switched);
    if (!online && !revoking && !checking) return view(record.mode);
    if (action === 'view') {
      if (last?.state === 'connected' && (now() < last.seen || now() - last.seen >= 60000 ||
          performance.now() - last.monotonic >= 60000 || serverNow() >= timestamp(record.binding.expires_at)))
        return view('active');
      return view(record.redeemPending ? 'uncertain' : last?.state ?? record.mode);
    }
    if (displaced()) return freeze();

    try {
      if (record.mode === 'approving') {
        // A lost response is reconciled with the original proof and version.
        if (!record.redeemPending) await save({...record, version, redeemPending: true});
        if (displaced()) return freeze();
        const binding = await send('device-bindings/redeem', {code_verifier: record.proof,
          runtime_version: record.version, scheduled_reviews: true, client: 'chrome'});
        validateBinding(binding, serverNow());
        const changed = record.approver && binding.employee_id !== record.approver;
        access = last = undefined;
        await save({schema: 1, mode: 'active', binding, offset, name: record.name,
          version: record.version, handle: record.handle});
        if (changed || displaced()) return freeze();
        if (outdated()) return upgrade();
        await schedule(true);
        if (displaced()) return freeze();
      }
      const {binding} = record;
      if (checking) {
        const result = await send('device-bindings/revocation-status', { registration_token: binding.device_bearer });
        exact(result, ['revoked']);
        if (result.revoked === false) return disable('paused');
        valid(result.revoked === true);
        return clear('revoked');
      }
      const bearer = await credential(binding);
      if (displaced()) return freeze();
      const path = 'automation/resources/' + binding.resource_id;
      if (revoking) {
        const result = await send(path + '/device-revocation', { resource_generation: binding.resource_generation }, bearer);
        exact(result, ['revoked']);
        valid(result.revoked === true);
        return clear('revoked');
      }
      const status = await send(path, undefined, bearer);
      if (displaced()) return freeze();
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
      if (displaced()) return freeze();
      verifyResource(heart, binding);
      valid(heart.revision === status.revision + 1 && ['READY', 'BUSY', 'OFFLINE'].includes(heart.state));
      timestamp(heart.received_at);
      last = { state: heart.state === 'OFFLINE' ? 'offline' : 'connected', heartbeat: heart.received_at, seen: now(), monotonic: performance.now() };
      return view(last.state);
    } catch (error) {
      if (displaced()) return freeze();
      if (error instanceof Waiting) {
        await save({...record, redeemPending: false});
        last = undefined;
        return view('approving');
      }
      if (record.mode === 'revoking') return view('revoking');
      if (error instanceof Denied) return disable('denied');
      if (record.redeemPending) return view('uncertain');
      last = {...last, state: 'offline'};
      return view('offline');
    }
  }

  return (action, handle) => {
    if (action === 'owner') {
      valid(validEmployee(handle));
      const changed = employee && employee !== handle;
      employee = handle;
      if (changed) {
        last = access = undefined;
      }
    }
    queue = queue.then(() => run(action, handle))
      .catch(() => ({state: 'unavailable', mode: 'unknown'}));
    return queue;
  };
}
