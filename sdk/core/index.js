// Browser transport and error semantics follow Portal's api/http.js and api/core.ts.
// Paths and headers are built only here. No configurable origin, arbitrary method or bearer.
const base = '/api/core/v1';
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const moduleId = value => ['P1', 'P2', 'P3', 'P4'].includes(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const text = value => typeof value === 'string' && value.trim() !== '';
const bool = value => typeof value === 'boolean';
const strings = values => Array.isArray(values) && values.every(text);

export class CoreError extends Error {
  constructor(status, code, outcome = 'NOT_APPLIED', requestId = '', retryable = false) {
    super(outcome === 'UNKNOWN' ? '操作结果待确认，请核对原记录，勿重复提交。' :
      code === 'ACTOR_CHANGED' ? '登录员工已变化，请重新进入。' :
      code === 'CSRF_FAILED' ? '登录状态已变化或无法核实，请重新进入。' :
      code === 'MAINTENANCE' ? '系统维护中，请稍后查看。' :
      status === 401 ? '请重新登录。' : status === 403 ? '当前没有操作权限。' :
      code === 'INVALID_INPUT' ? '请检查输入和操作编号。' : '未能完成请求，请核对当前状态。');
    this.name = 'CoreError';
    this.status = status;
    this.code = code;
    this.outcome = outcome;
    this.requestId = requestId;
    this.retryable = retryable;
  }
}

function input(ok) {
  if (!ok) throw new CoreError(0, 'INVALID_INPUT');
}

function check(ok) {
  if (!ok) throw new CoreError(200, 'INVALID_RESPONSE');
}

function segment(value) {
  input(id(value));
  return encodeURIComponent(value);
}

function query(path, values, allowed) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    input(allowed.includes(key));
    if (value === undefined) continue;
    if (key.endsWith('_id')) input(key === 'module_id' ? moduleId(value) : id(value));
    else if (key === 'limit') input(positive(value) && value <= 100);
    else if (key === 'include_counts') input(bool(value));
    else input(text(value));
    params.set(key, String(value));
  }
  return params.size ? path + '?' + params : path;
}

// Only compare the readable session check during a request. Read-only hosts may lack it.
function sessionMarker() {
  const prefix = '__Host-ops-core-csrf=';
  const cookies = globalThis.document?.cookie ?? '';
  return cookies.split(';').map(s => s.trim()).find(s => s.startsWith(prefix))?.slice(prefix.length);
}

function sameSession(before, outcome = 'NOT_APPLIED') {
  if (before !== sessionMarker()) throw new CoreError(0, 'CSRF_FAILED', outcome);
}

function csrf() {
  const cookie = sessionMarker();
  if (cookie) {
    try {
      const value = decodeURIComponent(cookie);
      if (/^[\x21-\x7e]+$/.test(value)) return value;
    } catch { /* Missing or malformed session check. */ }
  }
  throw new CoreError(0, 'CSRF_FAILED');
}

function notify(type, signal) {
  if (!signal?.aborted && typeof window !== 'undefined') window.dispatchEvent?.(new Event(type));
}

const requestId = value => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value) ? value : '';

async function request(path, signal, {method = 'GET', data, keys, sessionCheck, binary = false} = {}) {
  const before = sessionMarker();
  const writing = method !== 'GET';
  const fallback = writing ? 'UNKNOWN' : 'NOT_APPLIED';
  const headers = new Headers();
  let body;
  if (writing) {
    if (sessionCheck !== csrf()) throw new CoreError(0, 'CSRF_FAILED');
    headers.set('X-CSRF-Token', sessionCheck);
    if (keys) headers.set('Idempotency-Key', keys.idempotencyKey);
    if (keys?.operationId) headers.set('Operation-Id', keys.operationId);
    if (data instanceof FormData) body = data;
    else {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(data);
    }
  }
  signal?.throwIfAborted();
  let response;
  try {
    response = await fetch(base + path, {
      method, body, headers, signal, mode: 'same-origin', credentials: 'same-origin',
      redirect: 'error', cache: 'no-store',
    });
  } catch (error) {
    if (!writing && error?.name === 'AbortError') throw error;
    throw new CoreError(0, 'NETWORK_UNAVAILABLE', fallback);
  }
  const {status} = response;
  const trace = requestId(response.headers.get('X-Request-ID'));
  if (status === 401) notify('portal-auth-expired', signal);
  if (status === 202 && writing) throw new CoreError(status, 'HTTP_202', 'UNKNOWN', trace);
  if (binary && response.ok) {
    if (status !== 200 || response.headers.get('Content-Type')?.split(';')[0] !== 'application/octet-stream')
      throw new CoreError(status, 'INVALID_RESPONSE', 'NOT_APPLIED', trace);
    let blob;
    try { blob = await response.blob(); }
    catch { throw new CoreError(status, 'INVALID_RESPONSE', 'NOT_APPLIED', trace); }
    sameSession(before);
    return blob;
  }
  let payload;
  try { payload = await response.json(); }
  catch { throw new CoreError(status, 'INVALID_RESPONSE', fallback, trace); }
  if (!response.ok) {
    if (status === 503 && response.headers.get('X-Ops-Maintenance') === '1' &&
        payload?.status === 'maintenance' && payload.business_available === false) {
      notify('portal-maintenance', signal);
      throw new CoreError(status, 'MAINTENANCE', 'NOT_APPLIED', trace);
    }
    const detail = payload?.error;
    const code = typeof detail?.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(detail.code)
      ? detail.code : 'HTTP_' + status;
    const outcome = ['UNKNOWN', 'NOT_APPLIED'].includes(detail?.outcome) ? detail.outcome : fallback;
    throw new CoreError(status, code, outcome, requestId(detail?.request_id) || trace, detail?.retryable === true);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      (keys?.operationId && response.headers.get('Operation-Id') !== keys.operationId))
    throw new CoreError(status, 'INVALID_RESPONSE', fallback, trace);
  sameSession(before, fallback);
  return payload;
}

function employeeRow(row) {
  return id(row?.employee_id) && text(row.name) && ['ACTIVE', 'INACTIVE'].includes(row.status) &&
    bool(row.is_superadmin) && positive(row.revision);
}

async function current(signal) {
  const row = await request('/me', signal);
  check(employeeRow(row) && row.status === 'ACTIVE');
  const {employee_id, name, status, is_superadmin, revision} = row;
  return Object.freeze({employee_id, name, status, is_superadmin, revision});
}

function membership(row, employee, brand) {
  if (row?.employee_id !== employee || row.brand_id !== brand ||
      !Number.isSafeInteger(row.current_brand_access_epoch) || row.current_brand_access_epoch < 0) return false;
  if (row.configured === false)
    return row.active === null && row.brand_epoch === null && row.revision === null && row.effective === false;
  return row.configured === true && bool(row.active) && Number.isSafeInteger(row.brand_epoch) && row.brand_epoch >= 0 &&
    positive(row.revision) && bool(row.effective) &&
    (!row.effective || (row.active && row.brand_epoch === row.current_brand_access_epoch));
}

function validTask(row) {
  return id(row?.execution_id) && (id(row.task_id) || row.task_id === '') && id(row.brand_id) &&
    id(row.application_id) && text(row.state) && date(row.created_at);
}

function metadata(row, file, brand) {
  return id(file) && row?.file_id === file && row.brand_id === brand && moduleId(row.module_id) &&
    id(row.application_id) && (row.task_id === null || id(row.task_id)) &&
    text(row.original_name) && text(row.mime_type) && date(row.created_at) &&
    Number.isSafeInteger(row.size) && row.size >= 0 && positive(row.version) &&
    typeof row.sha256 === 'string' && /^[a-f0-9]{64}$/.test(row.sha256);
}

function receipt(row, actor) {
  if (!uuid(row?.operation_id) || !text(row.operation_type) || !date(row.created_at) || !date(row.updated_at) ||
      !['PENDING', 'UNKNOWN', 'COMMITTED', 'NOT_APPLIED'].includes(row.state)) return false;
  const mode = row.available_acknowledgement_mode;
  if (row.acknowledgement_state === 'ACKNOWLEDGED')
    return row.acknowledged_by === actor && date(row.acknowledged_at) && mode === null &&
      ['COMMITTED', 'NOT_APPLIED'].includes(row.state) &&
      ['OBJECT_VERIFIED', 'OUTCOME_ACKNOWLEDGED'].includes(row.acknowledgement_mode);
  if (row.acknowledgement_state !== 'UNACKNOWLEDGED' || row.acknowledged_by !== null ||
      row.acknowledged_at !== null || row.acknowledgement_mode !== null) return false;
  return mode === null || (mode === 'OBJECT_VERIFIED' && row.state === 'COMMITTED' && !!row.result_ref) ||
    (mode === 'OUTCOME_ACKNOWLEDGED' && ['COMMITTED', 'NOT_APPLIED'].includes(row.state) && !row.result_ref);
}

function page(row, cursor, valid) {
  check(Array.isArray(row.items) && row.items.every(valid) &&
    (row.next_cursor === null || (text(row.next_cursor) && row.next_cursor !== cursor)));
  return row;
}

const pages = ['limit', 'cursor'];
const statuses = ['PENDING', 'CLAIMED', 'ACCEPTED', 'REJECTED', 'UNKNOWN', 'CANCELLED', 'SUPPRESSED'];
const notificationId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

export async function createCoreClient(signal) {
  const employee = await current(signal);
  const actor = employee.employee_id;
  async function me(signal) {
    const row = await current(signal);
    if (row.employee_id !== actor) throw new CoreError(0, 'ACTOR_CHANGED');
    return row;
  }

  function adminOnly() {
    if (!employee.is_superadmin) throw new CoreError(403, 'PERMISSION_DENIED');
  }

  // A different account may have taken over the browser session while the page was open.
  async function read(path, signal, binary = false) {
    const before = sessionMarker();
    const row = await request(path, signal, {binary});
    const currentEmployee = await me(signal);
    sameSession(before);
    if (employee.is_superadmin !== currentEmployee.is_superadmin) throw new CoreError(403, 'PERMISSION_DENIED');
    return row;
  }

  async function list(path, filters, fields, valid, signal) {
    const row = await read(query(path, filters, [...pages, ...fields]), signal);
    return page(row, filters.cursor, valid);
  }

  async function permissions({brand_id, module_id, application_id}, signal) {
    input(id(brand_id) && (application_id === undefined || moduleId(module_id)));
    const row = await read(query('/me/permissions', {brand_id, module_id, application_id},
      ['brand_id', 'module_id', 'application_id']), signal);
    check(row.employee_id === actor && row.brand_id === brand_id && Number.isSafeInteger(row.authorization_revision) &&
      row.authorization_revision >= 0 && Array.isArray(row.permissions) && row.permissions.every(p =>
        moduleId(p?.module_id) && id(p.application_id) && text(p.action) &&
        (!module_id || p.module_id === module_id) && (!application_id || p.application_id === application_id)));
    return row;
  }

  async function tasks(filters = {}, signal) {
    const {cursor, include_counts, brand_id, application_id} = filters;
    input(!cursor || (id(cursor) && !include_counts));
    const path = query('/me/platform-tasks', {...filters, view: 'tasks'},
      ['cursor', 'view', 'q', 'status', 'brand_id', 'application_id', 'module_id', 'include_counts']);
    const value = await read(path, signal);
    check(value.source === 'core_executions');
    if (include_counts) check(['all', 'pending', 'running', 'waiting', 'failed'].every(key =>
      Number.isSafeInteger(value.counts?.[key]) && value.counts[key] >= 0));
    // This handler uses an empty string at the end, unlike the catalog endpoints.
    if (value.next_cursor === '') value.next_cursor = null;
    return page(value, cursor, row => validTask(row) && (!brand_id || row.brand_id === brand_id) &&
      (!application_id || row.application_id === application_id));
  }

  async function task(execution, signal) {
    const row = await read('/me/platform-tasks/' + segment(execution), signal);
    check(validTask(row) && row.execution_id === execution && moduleId(row.module_id) &&
      ['AVAILABLE', 'NOT_CONNECTED', 'UNAVAILABLE'].includes(row.source_state) &&
      ['COMPLETED', 'FAILED', 'UNKNOWN'].includes(row.business_state) &&
      (row.business_state === 'UNKNOWN' || (row.source_state === 'AVAILABLE' && text(row.evidence_ref))));
    return row;
  }

  async function fileMetadata(file, brand, signal) {
    const row = await read('/files/' + segment(file) + '/metadata?brand_id=' + segment(brand), signal);
    check(metadata(row, file, brand));
    return row;
  }

  async function operation(operationId, signal) {
    input(uuid(operationId));
    const row = await read('/operations/' + operationId, signal);
    check(receipt(row, actor) && row.operation_id === operationId);
    return row;
  }

  async function operations(filters = {}, signal) {
    input(filters.view === undefined || filters.view === 'recent');
    return list('/operations', filters, ['view'], row => receipt(row, actor), signal);
  }

  async function taskName(execution, signal) {
    const row = await read('/me/executions/' + segment(execution) + '/display-name', signal);
    check(row.execution_id === execution && text(row.display_name) && positive(row.revision));
    return row;
  }

  async function notification(execution, signal) {
    const row = await read('/me/executions/' + segment(execution) + '/notifications', signal);
    check(row.execution_id === execution && notificationId(row.notification_id) && uuid(row.recipient_id) &&
      row.trigger === 'REMINDER' && row.event_revision === 0 && positive(row.revision) &&
      statuses.includes(row.status) && date(row.remind_at) && bool(row.immediate) && bool(row.enabled));
    return row;
  }

  async function notificationHistory(execution, signal) {
    const row = await read('/me/executions/' + segment(execution) + '/notifications/history', signal);
    check(Array.isArray(row.items) && row.items.every(item => notificationId(item?.notification_id) &&
      text(item.trigger) && text(item.recipient_name) && positive(item.revision) && date(item.updated_at) &&
      [...statuses, 'AWAITING', 'ADVANCE_PENDING'].includes(item.status)) &&
      new Set(row.items.map(item => item.notification_id)).size === row.items.length);
    return row.items;
  }

  async function notificationSelf({brand_id, application_id}, signal) {
    const row = await read('/me/task-notification-self?brand_id=' + segment(brand_id) +
      '&application_id=' + segment(application_id), signal);
    check(row.has_more === false && Array.isArray(row.items) && (row.state === 'AVAILABLE'
      ? row.items.length === 1 && uuid(row.items[0]?.recipient_id) && text(row.items[0].display_name)
      : ['NOT_CONNECTED', 'UNAVAILABLE'].includes(row.state) && row.items.length === 0));
    return row;
  }

  async function checkOpenOperations(signal) {
    const seen = new Set();
    let cursor;
    for (let count = 0; count < 100; count++) {
      const open = await operations({cursor}, signal);
      if (open.items.some(row => row.state !== 'NOT_APPLIED'))
        throw new CoreError(409, 'OPERATION_GATE_OCCUPIED', 'UNKNOWN');
      cursor = open.next_cursor;
      if (cursor === null) return;
      check(!seen.has(cursor));
      seen.add(cursor);
    }
    throw new CoreError(200, 'INVALID_RESPONSE');
  }

  // Take the session check before /me. A replacement session must not supply the write header.
  async function checkWriter(signal) {
    const before = csrf();
    await me(signal);
    return before;
  }

  // A key represents exactly one user intent. A lost response never schedules another write.
  const attempts = new Set();
  async function send(path, method, data, {idempotencyKey, operationId}, signal) {
    input(id(idempotencyKey) && (operationId === undefined || uuid(operationId)));
    if (operationId) {
      // Require an enabled receipt reader. A missing route must not look like an absent receipt.
      await checkOpenOperations(signal);
      try {
        await operation(operationId, signal);
        throw new CoreError(409, 'OPERATION_ALREADY_EXISTS', 'UNKNOWN');
      } catch (error) {
        if (!(error instanceof CoreError && error.status === 404 && error.code === 'RESOURCE_NOT_FOUND')) throw error;
      }
    }
    const sessionCheck = await checkWriter(signal);
    if (attempts.has(idempotencyKey) || (operationId && attempts.has(operationId)))
      throw new CoreError(409, 'ALREADY_SUBMITTED', 'UNKNOWN');
    attempts.add(idempotencyKey);
    if (operationId) attempts.add(operationId);
    return request(path, signal, {method, data, sessionCheck, keys: {idempotencyKey, operationId}});
  }

  // A failed read-back or an interrupted acknowledgement cannot undo the preceding mutation.
  async function verify(operationId, type, signal, readBack) {
    let original;
    try {
      if (operationId) {
        original = await operation(operationId, signal);
        check(original.operation_type === type);
        if (original.state === 'NOT_APPLIED') throw new CoreError(409, 'OPERATION_NOT_APPLIED');
        check(original.state === 'COMMITTED' && original.result_ref);
      }
      const value = await readBack(original?.result_ref);
      if (original && original.acknowledgement_state !== 'ACKNOWLEDGED') {
        check(original.available_acknowledgement_mode === 'OBJECT_VERIFIED');
        const sessionCheck = await checkWriter(signal);
        const confirmed = await request('/operations/' + operationId + '/acknowledgement', signal,
          {method: 'PUT', sessionCheck, data: {mode: 'OBJECT_VERIFIED'}});
        check(receipt(confirmed, actor) && confirmed.operation_id === operationId &&
          confirmed.operation_type === type && confirmed.state === 'COMMITTED' &&
          confirmed.acknowledgement_state === 'ACKNOWLEDGED' && confirmed.acknowledgement_mode === 'OBJECT_VERIFIED');
      }
      return value;
    } catch (error) {
      if (error instanceof CoreError && error.code === 'OPERATION_NOT_APPLIED' && original?.state === 'NOT_APPLIED')
        throw error;
      throw new CoreError(error?.status || 0, 'READBACK_UNCONFIRMED', 'UNKNOWN', error?.requestId || '');
    }
  }

  async function renameTask(execution, displayName, {idempotencyKey, operationId}, signal) {
    input(uuid(operationId) && text(displayName) && displayName === displayName.trim() &&
      [...displayName].length <= 90 && !/[\x00-\x1f\x7f-\x9f]/.test(displayName));
    await send('/me/executions/' + segment(execution) + '/display-name', 'PUT',
      {display_name: displayName}, {idempotencyKey, operationId}, signal);
    return verify(operationId, 'execution.display-name.update', signal, async ref => {
      check(ref.type === 'execution-display-name' && ref.id === execution && ref.employee_id === actor &&
        positive(ref.revision));
      const row = await taskName(execution, signal);
      check(row.display_name === displayName && row.revision >= ref.revision);
      return row;
    });
  }

  async function setSelfReminder(execution, {remind_at, ...extra}, {idempotencyKey, operationId}, signal) {
    input(uuid(operationId) && !Object.keys(extra).length && (remind_at === undefined || date(remind_at)));
    const scope = await task(execution, signal);
    const self = await notificationSelf(scope, signal);
    if (self.state !== 'AVAILABLE') throw new CoreError(0, 'RECIPIENT_UNAVAILABLE');
    const recipient_id = self.items[0].recipient_id;
    await send('/me/executions/' + segment(execution) + '/notifications', 'POST',
      {recipient_id, remind_at}, {idempotencyKey, operationId}, signal);
    return verify(operationId, 'task-notification.create', signal, async ref => {
      check(ref.type === 'task-notification' && ref.execution_id === execution && ref.employee_id === actor &&
        ref.brand_id === scope.brand_id && ref.application_id === scope.application_id &&
        ref.module_id === scope.module_id && positive(ref.revision));
      const row = await notification(execution, signal);
      check(row.notification_id === ref.id && row.revision >= ref.revision && row.recipient_id === recipient_id &&
        !row.include_result && !row.additional_recipient_ids && row.immediate === (remind_at === undefined) &&
        (remind_at === undefined || Date.parse(row.remind_at) === Date.parse(remind_at)));
      return row;
    });
  }

  async function uploadFile({brand_id, module_id, application_id, task_id, previous_file_id, file},
    {idempotencyKey, operationId}, signal) {
    input(id(brand_id) && moduleId(module_id) && id(application_id) && (task_id === undefined || id(task_id)) &&
      (previous_file_id === undefined || id(previous_file_id)) && file instanceof File && text(file.name) &&
      [...file.name].length <= 255 && !/[\\/\r\n\0]/.test(file.name) && !['.', '..'].includes(file.name));
    // The server authorizes the scope before it consumes the file part.
    const data = new FormData();
    data.append('brand_id', brand_id);
    data.append('module_id', module_id);
    data.append('application_id', application_id);
    if (task_id) data.append('task_id', task_id);
    if (previous_file_id) data.append('previous_file_id', previous_file_id);
    data.append('file', file, operationId ? file.name.replaceAll('%', '%25') : file.name);
    const received = await send('/files', 'POST', data, {idempotencyKey, operationId}, signal);
    return verify(operationId, 'file.upload', signal, async ref => {
      check(metadata(received, received.file_id, brand_id) && received.size === file.size &&
        received.module_id === module_id && received.application_id === application_id &&
        received.task_id === (task_id ?? null));
      if (ref) check(ref.type === 'file' && ref.id === received.file_id && ref.brand_id === brand_id &&
        ref.module_id === module_id && ref.application_id === application_id && ref.version === received.version);
      const row = await fileMetadata(received.file_id, brand_id, signal);
      check(row.version === received.version && row.sha256 === received.sha256 && row.size === received.size &&
        row.application_id === application_id && row.module_id === module_id && row.task_id === received.task_id);
      return row;
    });
  }

  async function downloadFile({file_id, brand_id, reason}, {idempotencyKey, operationId}, signal) {
    input(operationId === undefined && id(brand_id) && text(reason) && [...reason].length <= 500);
    const path = '/files/' + segment(file_id);
    const before = sessionMarker();
    const grant = await send(path + '/access-authorizations', 'POST',
      {brand_id, operation: 'DOWNLOAD', reason}, {idempotencyKey}, signal);
    sameSession(before, 'UNKNOWN');
    if (grant.file_id !== file_id || !id(grant.authorization_id) || !date(grant.expires_at))
      throw new CoreError(201, 'INVALID_RESPONSE', 'UNKNOWN');
    if (Date.parse(grant.expires_at) <= Date.now()) throw new CoreError(403, 'DOWNLOAD_EXPIRED');
    const url = query(path + '/content', {brand_id, authorization_id: grant.authorization_id},
      ['brand_id', 'authorization_id']);
    return read(url, signal, true);
  }

  async function auditEvents(filters = {}, signal) {
    adminOnly();
    const {brand_id, actor_id, application_id, occurred_from, occurred_to, status} = filters;
    if (occurred_from !== undefined || occurred_to !== undefined || status !== undefined) {
      input(date(occurred_from) && date(occurred_to) && Date.parse(occurred_from) < Date.parse(occurred_to) &&
        (!status || ['success', 'failed', 'cancelled', 'partial'].includes(status)));
      filters = {...filters, sort: 'occurred_at_desc'};
    }
    return list('/audit-events', filters,
      ['brand_id', 'actor_id', 'application_id', 'sort', 'occurred_from', 'occurred_to', 'status'],
      row => id(row?.receipt_id) && text(row.action) && text(row.status) && date(row.occurred_at) &&
        (!brand_id || row.brand_id === brand_id) && (!actor_id || row.actor_id === actor_id) &&
        (!application_id || row.application_id === application_id) && (!status || row.status === status), signal);
  }

  return Object.freeze({
    employee, me, permissions, tasks, task, taskName, renameTask, operations, operation, auditEvents,
    notificationSelf, notification, notificationHistory, setSelfReminder, fileMetadata, uploadFile, downloadFile,
    brands(filters = {}, signal) {
      return list('/brands', filters, ['q'], row =>
        id(row?.brand_id) && text(row.name) && row.status === 'ACTIVE' && positive(row.revision), signal);
    },
    async applications({brand_id, ...filters}, signal) {
      input(id(brand_id));
      return list('/applications', {...filters, brand_id}, ['brand_id'], row =>
        id(row?.application_id) && moduleId(row.module_id) && text(row.name) && bool(row.active) &&
        strings(row.actions) && positive(row.revision), signal);
    },
    async employees(filters = {}, signal) {
      adminOnly();
      return list('/employees', filters, [], employeeRow, signal);
    },
    async roles(filters = {}, signal) {
      adminOnly();
      return list('/roles', filters, ['brand_id', 'module_id'], row =>
        id(row?.role_id) && text(row.name) && Array.isArray(row.permissions) && positive(row.revision), signal);
    },
    async openings(brandId, filters = {}, signal) {
      adminOnly();
      return list('/brands/' + segment(brandId) + '/application-openings', filters, ['module_id', 'application_id'],
        row => row?.brand_id === brandId && moduleId(row.module_id) && id(row.application_id) &&
          (!filters.module_id || row.module_id === filters.module_id) &&
          (!filters.application_id || row.application_id === filters.application_id) &&
          bool(row.application_active) && Number.isSafeInteger(row.brand_access_epoch) && row.brand_access_epoch >= 0 &&
          (row.configured === false ? row.enabled === null && row.revision === null :
            row.configured === true && bool(row.enabled) && positive(row.revision)), signal);
    },
    async brandMembership(employeeId, brandId, signal) {
      adminOnly();
      const row = await read('/employees/' + segment(employeeId) + '/brand-memberships?brand_id=' + segment(brandId), signal);
      check(membership(row, employeeId, brandId));
      return row;
    },
    async moduleMemberships(employeeId, brandId, filters = {}, signal) {
      adminOnly();
      const path = '/employees/' + segment(employeeId) + '/brands/' + segment(brandId) + '/module-memberships';
      return list(path, filters, ['module_id'], row => membership(row, employeeId, brandId) &&
        moduleId(row.module_id) && (!filters.module_id || row.module_id === filters.module_id), signal);
    },
    async grants(employeeId, brandId, filters = {}, signal) {
      adminOnly();
      input(id(brandId));
      return list('/employees/' + segment(employeeId) + '/grants', {...filters, brand_id: brandId}, ['brand_id'],
        row => row?.employee_id === employeeId && row.brand_id === brandId && id(row.grant_id) &&
          moduleId(row.module_id) && id(row.application_id) && positive(row.revision), signal);
    },
  });
}
