import assert from 'node:assert/strict';
import test from 'node:test';
import * as sdk from '@ops-platform/core-sdk';

const employee = {employee_id: 'e1', name: '员工', status: 'ACTIVE', is_superadmin: false, revision: 1};
const admin = {...employee, is_superadmin: true};
const scope = {brand_id: 'scope1', module_id: 'P1', application_id: 'app1'};
const now = '2026-01-02T12:00:00Z';
const execution = {...scope, task_id: 't1', execution_id: 'x1', state: 'EXECUTION_COMPLETED', created_at: now,
  business_state: 'UNKNOWN', source_state: 'NOT_CONNECTED', evidence_ref: null, receipt: null, error_code: null};
const keys = {operationId: '11111111-1234-4567-abcd-123456789000', idempotencyKey: 'key1'};
const recipient = '33333333-1234-4567-abcd-123456789000';
const operationPath = '/operations/' + keys.operationId;
const notificationPath = '/me/executions/x1/notifications';
const namePath = '/me/executions/x1/display-name';
const file = new File(['abc'], '100%.csv');
const metadata = {...scope, file_id: 'f1', size: 3, sha256: '0'.repeat(64), version: 1, task_id: null,
  mime_type: 'application/octet-stream', original_name: file.name, created_at: now};
const download = {file_id: 'f1', brand_id: 'scope1', reason: '查看原件'};
const grant = {file_id: 'f1', authorization_id: 'a1', expires_at: '2099-01-01T12:00:00Z'};
const page = (...items) => ({items, next_cursor: null});
const json = (body, status = 200, headers) => Response.json(body, {status, headers});
const failed = (code, status = 404) => json({error: {code, outcome: 'NOT_APPLIED'}}, status);
const readback = (type, ref) => ({
  operation_id: keys.operationId, operation_type: type, created_at: now, updated_at: now,
  state: 'COMMITTED', acknowledgement_state: 'UNACKNOWLEDGED', acknowledgement_mode: null,
  acknowledgement_reason: null, acknowledged_at: null, acknowledged_by: null,
  available_acknowledgement_mode: 'OBJECT_VERIFIED', result_ref: ref,
});
const taskNameReceipt = readback('execution.display-name.update',
  {...scope, employee_id: 'e1', type: 'execution-display-name', id: 'x1', revision: 2});
const name = {execution_id: 'x1', display_name: '校对', revision: 2};
const unknown = {name: 'CoreError', outcome: 'UNKNOWN'};

// Every test uses a local responder. No session or network is needed.
function browser(t, route, actor = employee) {
  const calls = [];
  const events = [];
  globalThis.document = {cookie: '__Host-ops-core-csrf=sample%2Dcheck'};
  globalThis.window = new EventTarget();
  for (const event of ['portal-maintenance', 'portal-auth-expired'])
    window.addEventListener(event, () => events.push(event));
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    const relative = path.slice('/api/core/v1'.length);
    calls.push({path, relative, ...options});
    if (relative === '/me') return json(typeof actor === 'function' ? actor() : actor);
    const response = await route(relative, options);
    if (response instanceof Response) return response;
    return json(response);
  });
  return {calls, events, writes: () => calls.filter(c => c.method !== 'GET')};
}

function protectedRoutes(receipt, route) {
  let written = false;
  return async (path, options) => {
    if (path === '/operations') return page();
    if (path === operationPath) return written ? receipt : failed('RESOURCE_NOT_FOUND');
    if (path === operationPath + '/acknowledgement')
      return {...receipt, acknowledgement_state: 'ACKNOWLEDGED', acknowledgement_mode: 'OBJECT_VERIFIED',
        acknowledged_by: 'e1', acknowledged_at: now, acknowledgement_reason: 'VERIFIED',
        available_acknowledgement_mode: null};
    if (options.method !== 'GET') {
      written = true;
      const result = await route(path, options);
      return result instanceof Response ? result : json(result, 200, {'Operation-Id': keys.operationId});
    }
    return route(path, options);
  };
}

test('唯一公开入口绑定同源员工，不允许透传地址、方法或伪造身份', async t => {
  const {calls} = browser(t, () => page());
  const client = await sdk.createCoreClient();
  assert.deepEqual(Object.keys(sdk), ['CoreError', 'createCoreClient']);
  assert.ok(Object.isFrozen(client) && Object.isFrozen(client.employee));
  assert.deepEqual(client.employee, employee);
  assert.equal(client.request, undefined);
  for (const value of ['../me', '//other', 'a#b', 'a%2fb', '..', 'a\\b', 'a?id=b', ['e1']])
    await assert.rejects(client.task(value), {code: 'INVALID_INPUT'});
  await assert.rejects(client.applications({}), {code: 'INVALID_INPUT'});
  await assert.rejects(client.tasks({employee_id: 'e2'}), {code: 'INVALID_INPUT'});
  await assert.rejects(client.brands({method: 'DELETE'}), {code: 'INVALID_INPUT'});
  assert.equal(calls.length, 1);
  await client.brands({q: '甲&b=2'});
  assert.equal(calls[1].relative, '/brands?q=%E7%94%B2%26b%3D2');
  for (const call of calls) {
    assert.match(call.path, /^\/api\/core\/v1\//);
    assert.equal(call.credentials, 'same-origin');
    assert.equal(call.mode, 'same-origin');
    assert.equal(call.redirect, 'error');
    assert.equal(call.cache, 'no-store');
    assert.equal(call.headers.has('X-CSRF-Token'), false);
    assert.equal(call.headers.has('Authorization'), false);
  }
});

test('普通员工拒绝全部管理读取，目录与实际授权分离', async t => {
  const {calls} = browser(t, path => path.startsWith('/applications?')
    ? page({...scope, actions: ['view'], name: '应用', active: true, revision: 1})
    : {...scope, employee_id: 'e1', permissions: [{...scope, action: 'view'}], authorization_revision: 2});
  const client = await sdk.createCoreClient();
  for (const fn of [client.employees, client.roles, client.auditEvents, client.openings, client.brandMembership,
    client.moduleMemberships, client.grants]) await assert.rejects(fn(), {status: 403});
  assert.equal(calls.length, 1);
  assert.equal((await client.applications({brand_id: 'scope1'})).items[0].application_id, 'app1');
  assert.equal((await client.permissions(scope)).permissions[0].action, 'view');
  assert.deepEqual(calls.slice(-2).map(call => call.relative),
    ['/me/permissions?brand_id=scope1&module_id=P1&application_id=app1', '/me']);
  await assert.rejects(client.permissions({brand_id: 'scope1', application_id: 'app1'}), {code: 'INVALID_INPUT'});
});

test('拒绝错员工、错范围、错模块与错应用的授权', async t => {
  const permission = {module_id: 'P1', application_id: 'app1', action: 'view'};
  const cases = [{employee_id: 'e2'}, {brand_id: 'scope2'}, {permissions: [{...permission, module_id: 'P2'}]},
    {permissions: [{...permission, application_id: 'app2'}]}];
  browser(t, () => ({brand_id: 'scope1', employee_id: 'e1', permissions: [permission],
    authorization_revision: 1, ...cases.shift()}));
  const client = await sdk.createCoreClient();
  while (cases.length) await assert.rejects(client.permissions(scope), {code: 'INVALID_RESPONSE'});
});

test('管理目录、成员、授权按归属和版本读取，审计按时间和状态过滤', async t => {
  const member = {employee_id: 'e1', brand_id: 'scope1', active: true, configured: true, effective: true,
    brand_epoch: 2, current_brand_access_epoch: 2, revision: 3};
  const routes = {
    '/employees': page(employee),
    '/roles': page({role_id: 'role1', name: '操作员', revision: 1, permissions: []}),
    '/brands/scope1/application-openings': page({...scope, application_active: true, configured: true,
      enabled: true, revision: 1, brand_access_epoch: 2}),
    '/employees/e1/brand-memberships?brand_id=scope1': member,
    '/employees/e1/brands/scope1/module-memberships?module_id=P1': page({...member, module_id: 'P1'}),
    '/employees/e1/grants?brand_id=scope1': page({...scope, employee_id: 'e1', grant_id: 'g1', revision: 2}),
  };
  const {calls} = browser(t, path => path.startsWith('/audit-events?')
    ? page({receipt_id: 'a1', action: 'file.upload', status: 'failed', occurred_at: now}) : routes[path], admin);
  const client = await sdk.createCoreClient();
  assert.equal((await client.employees()).items[0].name, '员工');
  assert.equal((await client.roles()).items[0].role_id, 'role1');
  assert.equal((await client.openings('scope1')).items[0].enabled, true);
  assert.equal((await client.brandMembership('e1', 'scope1')).effective, true);
  assert.equal((await client.moduleMemberships('e1', 'scope1', {module_id: 'P1'})).items[0].effective, true);
  assert.equal((await client.grants('e1', 'scope1')).items[0].grant_id, 'g1');
  await client.auditEvents({occurred_from: now, occurred_to: '2026-01-03T12:00:00Z', status: 'failed'});
  assert.match(calls.at(-2).relative, /status=failed&sort=occurred_at_desc$/);
  member.current_brand_access_epoch++;
  await assert.rejects(client.brandMembership('e1', 'scope1'), {code: 'INVALID_RESPONSE'});
  assert.ok(calls.every(row => row.method === 'GET'));
});

test('任务计数仅限首页，空游标结束，执行完成不推断业务成功', async t => {
  const routes = [
    {source: 'core_executions', items: [execution], next_cursor: '', counts: {all: 1, running: 0, failed: 0, pending: 0, waiting: 0}},
    execution, {...execution, business_state: 'COMPLETED'}, {...execution, execution_id: 'x2'},
    {source: 'core_executions', items: [execution], next_cursor: 'x1'},
  ];
  browser(t, () => routes.shift());
  const client = await sdk.createCoreClient();
  await assert.rejects(client.tasks({cursor: 'x1', include_counts: true}), {code: 'INVALID_INPUT'});
  const result = await client.tasks({include_counts: true});
  assert.equal(result.next_cursor, null);
  assert.equal(result.counts.all, 1);
  assert.equal((await client.task('x1')).business_state, 'UNKNOWN');
  await assert.rejects(client.task('x1'), {code: 'INVALID_RESPONSE'});
  await assert.rejects(client.task('x1'), {code: 'INVALID_RESPONSE'});
  await assert.rejects(client.tasks({cursor: 'x1'}), {code: 'INVALID_RESPONSE'});
});

test('账号切换后丢弃迟到的读取，阻止旧账号发起写入', async t => {
  let actor = employee;
  const {writes} = browser(t, () => execution, () => actor);
  const client = await sdk.createCoreClient();
  actor = {...actor, employee_id: 'e2'};
  await assert.rejects(client.task('x1'), {code: 'ACTOR_CHANGED'});
  await assert.rejects(client.downloadFile(download, {idempotencyKey: 'k'}), {code: 'ACTOR_CHANGED'});
  assert.equal(writes().length, 0);
});

test('创建实例时即使旧员工身份迟到，也不交付旧实例', async t => {
  browser(t, () => page(), () => {
    document.cookie = '__Host-ops-core-csrf=other';
    return employee;
  });
  await assert.rejects(sdk.createCoreClient(), {code: 'CSRF_FAILED'});
});

test('只读场景不要求防伪值，写入仍需防伪值', async t => {
  const {writes} = browser(t, () => execution);
  delete globalThis.document;
  const client = await sdk.createCoreClient();
  assert.equal((await client.task('x1')).execution_id, 'x1');
  await assert.rejects(client.downloadFile(download, {idempotencyKey: 'k'}), {code: 'CSRF_FAILED'});
  assert.equal(writes().length, 0);
});

const permissions = {brand_id: scope.brand_id, employee_id: employee.employee_id,
  permissions: [{...scope, action: 'view'}], authorization_revision: 2};
const fileResponse = () => new Response('abc', {headers: {'Content-Type': 'application/octet-stream'}});
const readCases = [
  ['本人身份', client => client.me(), () => null, 2],
  ['任务详情', client => client.task('x1'), () => execution, 2],
  ['有效权限', client => client.permissions(scope), () => permissions, 2],
  ['文件下载', client => client.downloadFile(download, {idempotencyKey: 'k'}),
    path => path.endsWith('/access-authorizations') ? grant : fileResponse(), 3],
];

for (const [label, read, route, finalRead] of readCases) {
  test(label + '的最后一次身份核对在途中切换登录，旧员工响应仍须丢弃', async t => {
    let reads = 0;
    browser(t, route, () => {
      if (++reads === finalRead) document.cookie = '__Host-ops-core-csrf=other';
      return employee;
    });
    const client = await sdk.createCoreClient();
    await assert.rejects(read(client), {code: 'CSRF_FAILED'});
    assert.equal(reads, finalRead);
  });
}

for (const [label, read, route] of readCases.slice(1)) {
  test(label + '响应到达前切换登录，不能等到读取完成才记录新会话', async t => {
    browser(t, path => {
      if (!path.endsWith('/access-authorizations')) document.cookie = '';
      return route(path);
    });
    const client = await sdk.createCoreClient();
    await assert.rejects(read(client), {code: 'CSRF_FAILED'});
  });
}

test('文件响应头已到达，正文读取期间换人也不交出文件', async t => {
  browser(t, path => {
    if (path.endsWith('/access-authorizations')) return grant;
    const response = fileResponse();
    const blob = response.blob.bind(response);
    response.blob = async () => {
      const value = await blob();
      document.cookie = '__Host-ops-core-csrf=other';
      return value;
    };
    return response;
  });
  const client = await sdk.createCoreClient();
  await assert.rejects(client.downloadFile(download, {idempotencyKey: 'k'}), {code: 'CSRF_FAILED'});
});

test('授权返回时换人，不继续请求文件正文', async t => {
  const {calls} = browser(t, () => {
    document.cookie = '__Host-ops-core-csrf=other';
    return grant;
  });
  const client = await sdk.createCoreClient();
  await assert.rejects(client.downloadFile(download, {idempotencyKey: 'k'}), {code: 'CSRF_FAILED', outcome: 'UNKNOWN'});
  assert.equal(calls.at(-1).relative, '/files/f1/access-authorizations');
});

test('身份检查在途时更换会话，即使旧身份响应迟到也不提交', async t => {
  let reads = 0;
  const {writes} = browser(t, () => grant, () => {
    if (++reads === 2) document.cookie = '__Host-ops-core-csrf=rotated';
    return employee;
  });
  const client = await sdk.createCoreClient();
  await assert.rejects(client.downloadFile(download, {idempotencyKey: 'k'}), {code: 'CSRF_FAILED'});
  assert.equal(writes().length, 0);
});

test('读取期间收回管理权限，丢弃旧响应', async t => {
  let reads = 0;
  browser(t, () => page(employee), () => ++reads === 1 ? admin : employee);
  const client = await sdk.createCoreClient();
  await assert.rejects(client.employees(), {code: 'PERMISSION_DENIED'});
});

test('登录过期与维护事件保留，响应错误不回显服务端消息', async t => {
  const responses = [json({error: {message: '不得原样返回', code: 'unsafe code', request_id: 'invalid!',
    retryable: 'yes'}}, 401), json({status: 'maintenance', business_available: false}, 503, {'X-Ops-Maintenance': '1'})];
  const {events} = browser(t, () => responses.shift());
  const client = await sdk.createCoreClient();
  await assert.rejects(client.brands(), error => error instanceof sdk.CoreError && error.code === 'HTTP_401' &&
    !error.message.includes('不得原样返回') && error.requestId === '' && !error.retryable);
  await assert.rejects(client.brands(), {code: 'MAINTENANCE'});
  assert.deepEqual(events, ['portal-auth-expired', 'portal-maintenance']);
});

test('写请求携带防伪校验和幂等键，凭授权仅下载本人文件', async t => {
  const {calls, writes} = browser(t, path => path.endsWith('/access-authorizations')
    ? json(grant, 201) : new Response('abc', {headers: {'Content-Type': 'application/octet-stream'}}));
  const client = await sdk.createCoreClient();
  const blob = await client.downloadFile(download, {idempotencyKey: 'key'});
  assert.equal(await blob.text(), 'abc');
  const [write] = writes();
  assert.equal(write.relative, '/files/f1/access-authorizations');
  assert.equal(write.headers.get('Idempotency-Key'), 'key');
  assert.equal(write.headers.get('X-CSRF-Token'), 'sample-check');
  assert.equal(write.headers.get('Operation-Id'), null);
  assert.deepEqual(JSON.parse(write.body), {brand_id: 'scope1', reason: '查看原件', operation: 'DOWNLOAD'});
  assert.equal(calls.at(-2).relative, '/files/f1/content?brand_id=scope1&authorization_id=a1');
  document.cookie = '';
  await assert.rejects(client.downloadFile(download, {idempotencyKey: 'next'}), {code: 'CSRF_FAILED'});
  assert.equal(writes().length, 1);
});

test('错文件、授权过期、下载类型错误和意外局部响应均拒收', async t => {
  const responses = [{...grant, file_id: 'f2'}, {...grant, expires_at: '2000-01-01T00:00:00Z'},
    grant, new Response('broken'), grant, new Response('abc', {status: 206, headers: {'Content-Type': 'application/octet-stream'}})];
  browser(t, () => responses.shift());
  const client = await sdk.createCoreClient();
  for (const key of ['a', 'b', 'c', 'd'])
    await assert.rejects(client.downloadFile(download, {idempotencyKey: key}), sdk.CoreError);
  assert.equal(responses.length, 0);
});

test('超时、写入中断、202、解析失败和服务端待确认均不重试', async t => {
  const responses = [() => { throw new Error('offline'); },
    () => { throw new DOMException('cancelled', 'AbortError'); }, () => json({}, 202),
    () => new Response('invalid'), () => json({error: {code: 'DEPENDENCY_UNAVAILABLE', retryable: true, outcome: 'UNKNOWN'}}, 503)];
  const {writes} = browser(t, () => responses.shift()());
  const client = await sdk.createCoreClient();
  for (const key of ['a', 'b', 'c', 'd', 'e']) {
    await assert.rejects(client.downloadFile(download, {idempotencyKey: key}), unknown);
    await assert.rejects(client.downloadFile(download, {idempotencyKey: key}), {code: 'ALREADY_SUBMITTED'});
  }
  assert.equal(writes().length, 5);
});

test('读取原回执，核对同一执行的任务名称后仅做对象确认', async t => {
  const {writes} = browser(t, protectedRoutes(taskNameReceipt, path => path === namePath ? name : null));
  const client = await sdk.createCoreClient();
  assert.deepEqual(await client.renameTask('x1', '校对', keys), name);
  const changes = writes();
  assert.equal(changes.length, 2);
  assert.equal(changes[0].headers.get('Operation-Id'), keys.operationId);
  assert.equal(changes[0].headers.get('Idempotency-Key'), keys.idempotencyKey);
  assert.equal(changes[0].method, 'PUT');
  assert.deepEqual(JSON.parse(changes[0].body), {display_name: '校对'});
  assert.equal(changes[1].relative, operationPath + '/acknowledgement');
  assert.deepEqual(JSON.parse(changes[1].body), {mode: 'OBJECT_VERIFIED'});
  assert.equal(changes[1].headers.get('Idempotency-Key'), null);
});

test('已有或待确认操作、缺少回执入口时不再发起写入', async t => {
  const pending = {...taskNameReceipt, state: 'UNKNOWN', available_acknowledgement_mode: null, result_ref: undefined};
  const answers = [page(pending), page(), taskNameReceipt, page(), new Response('', {status: 404})];
  const {writes} = browser(t, () => answers.shift());
  const client = await sdk.createCoreClient();
  for (const code of ['OPERATION_GATE_OCCUPIED', 'OPERATION_ALREADY_EXISTS', 'INVALID_RESPONSE'])
    await assert.rejects(client.renameTask('x1', '校对', keys), {code});
  assert.equal(writes().length, 0);
});

test('检查未处理回执的所有页面，旧的待确认操作仍然阻止写入', async t => {
  const unacknowledged = {...taskNameReceipt, state: 'NOT_APPLIED', result_ref: undefined,
    available_acknowledgement_mode: 'OUTCOME_ACKNOWLEDGED'};
  const {writes} = browser(t, path => path === '/operations' ?
    {items: [unacknowledged], next_cursor: 'second'} : page(taskNameReceipt));
  const client = await sdk.createCoreClient();
  await assert.rejects(client.renameTask('x1', '校对', keys), {code: 'OPERATION_GATE_OCCUPIED'});
  assert.equal(writes().length, 0);
});

test('不可信回执、对象被改或回读失联均不自动确认', async t => {
  for (const [receipt, result] of [
    [{...taskNameReceipt, operation_id: '22222222-1234-4567-abcd-123456789000'}, name],
    [{...taskNameReceipt, result_ref: {...taskNameReceipt.result_ref, employee_id: 'e2'}}, name],
    [taskNameReceipt, {...name, revision: 1}], [taskNameReceipt, {...name, display_name: '已修改'}],
    [taskNameReceipt, failed('DEPENDENCY_UNAVAILABLE', 503)],
  ]) {
    await t.test(async child => {
      const {writes} = browser(child, protectedRoutes(receipt, (_, options) => options.method === 'GET' ? result : name));
      const client = await sdk.createCoreClient();
      await assert.rejects(client.renameTask('x1', '校对', keys), unknown);
      assert.equal(writes().length, 1);
    });
  }
});

test('仅允许本人提醒，投递历史保留未知状态，不提供任意收件人与重发入口', async t => {
  const item = {notification_id: 'a'.repeat(32), execution_id: 'x1', recipient_id: recipient,
    revision: 1, status: 'UNKNOWN', enabled: true, trigger: 'REMINDER', event_revision: 0, immediate: true, remind_at: now};
  const receipt = readback('task-notification.create', {...scope, type: 'task-notification', id: item.notification_id,
    employee_id: 'e1', execution_id: 'x1', revision: 1});
  const {writes} = browser(t, protectedRoutes(receipt, path => {
    if (path === '/me/platform-tasks/x1') return execution;
    if (path === '/me/task-notification-self?brand_id=scope1&application_id=app1')
      return {state: 'AVAILABLE', has_more: false, items: [{recipient_id: recipient, display_name: '本人'}]};
    if (path === notificationPath) return item;
    if (path === notificationPath + '/history') return {items: [{...item, recipient_name: '本人', updated_at: now}]};
  }));
  const client = await sdk.createCoreClient();
  await assert.rejects(client.setSelfReminder('x1', {recipient_id: 'other'}, keys), {code: 'INVALID_INPUT'});
  assert.equal((await client.setSelfReminder('x1', {}, keys)).status, 'UNKNOWN');
  assert.deepEqual(JSON.parse(writes()[0].body), {recipient_id: recipient});
  assert.equal((await client.notificationHistory('x1'))[0].status, 'UNKNOWN');
  assert.equal(writes().length, 2);
});

test('受保护上传先提交归属，再交文件，回读版本和摘要后确认', async t => {
  const receipt = readback('file.upload', {...scope, type: 'file', id: 'f1', version: 1});
  const {writes} = browser(t, protectedRoutes(receipt, path =>
    ['/files', '/files/f1/metadata?brand_id=scope1'].includes(path) ? metadata : null));
  const client = await sdk.createCoreClient();
  assert.deepEqual(await client.uploadFile({...scope, file}, keys), metadata);
  const sent = writes()[0];
  assert.equal(sent.headers.get('Content-Type'), null);
  assert.deepEqual([...sent.body.keys()], ['brand_id', 'module_id', 'application_id', 'file']);
  assert.equal(sent.body.get('file').name, '100%25.csv');
  assert.equal(writes()[1].relative, operationPath + '/acknowledgement');
});

test('不带上传回执的环境仍按原幂等键上传，读回摘要不一致只提示核对', async t => {
  const {writes} = browser(t, path => path === '/files' ? metadata : {...metadata, sha256: 'b'.repeat(64)});
  const client = await sdk.createCoreClient();
  await assert.rejects(client.uploadFile({...scope, file}, {idempotencyKey: 'legacy-key'}), unknown);
  assert.equal(writes().length, 1);
  assert.equal(writes()[0].body.get('file').name, '100%.csv');
});
