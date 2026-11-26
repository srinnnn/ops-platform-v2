// Integration probe: real archived Core, synthetic OIDC, HTTPS Portal proxy.
// No company identity, production data, insecure TLS, or identity headers.
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const portalRoot = fileURLToPath(new URL('..', import.meta.url));
function portalCheckout() {
  const git = (...args) => execFileSync('git', ['-C', portalRoot, '--no-optional-locks', ...args], { encoding: 'utf8' }).trim();
  assert.equal(fs.realpathSync(git('rev-parse', '--show-toplevel')), fs.realpathSync(portalRoot), 'probe must run from its Portal checkout');
  return { commit: git('rev-parse', 'HEAD'), clean: git('status', '--porcelain', '--untracked-files=normal') === '' };
}

const [manifestArgument, evidenceArgument] = process.argv.slice(2);
if (!manifestArgument || !evidenceArgument) throw new Error('Usage: node tools/check-core-integration.mjs fixture-manifest.json evidence.json');
const manifestPath = path.resolve(manifestArgument);
if (path.basename(manifestPath) !== 'fixture-manifest.json' || fs.lstatSync(manifestPath).isSymbolicLink()) throw new Error('Generated fixture manifest required');
const runPath = path.dirname(manifestPath);
const realRunPath = fs.realpathSync(runPath);
const evidencePath = path.resolve(evidenceArgument);
function isRunDescendant(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
if (!isRunDescendant(runPath, evidencePath)) throw new Error('Evidence must be inside the manifest run');
let evidenceParent = path.dirname(evidencePath);
while (!fs.existsSync(evidenceParent)) evidenceParent = path.dirname(evidenceParent);
const realEvidenceParent = fs.realpathSync(evidenceParent);
if (path.relative(realRunPath, realEvidenceParent) !== '' && !isRunDescendant(realRunPath, realEvidenceParent)) throw new Error('Evidence directory resolves outside the manifest run');
if (fs.existsSync(evidencePath)) throw new Error('Evidence already exists. Choose a new file in the manifest run');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
assert.equal(manifest.synthetic_only, true);
assert.match(manifest.portal_commit, /^[0-9a-f]{40}$/);
assert.equal(typeof manifest.operation_receipts, 'boolean');
assert.equal(manifest.source_commit, 'e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd');
assert.equal(manifest.portal_origin, 'https://localhost:19443');
assert.equal(manifest.core_target, 'http://127.0.0.1:19444');
const runtimePath = path.join(realRunPath, 'runtime');
const binaryPath = path.join(realRunPath, 'portal-fixture.exe');
assert.equal(fs.realpathSync(manifest.runtime), runtimePath, 'runtime must belong to the manifest run');
assert.equal(fs.realpathSync(manifest.binary), binaryPath, 'binary must belong to the manifest run');
const binarySha256 = createHash('sha256').update(fs.readFileSync(binaryPath)).digest('hex');
assert.equal(binarySha256, manifest.sha256.toLowerCase(), 'fixture binary SHA256');
const certificatePath = path.join(runtimePath, 'localhost-cert.pem');
assert.equal(fs.realpathSync(certificatePath), certificatePath, 'certificate must belong to the fixture runtime');
const portalBefore = portalCheckout();
assert.equal(portalBefore.clean, true, 'use a clean Portal checkout for probe evidence');
const agent = new https.Agent({ ca: fs.readFileSync(certificatePath), keepAlive: true });
const results = [];
assert.equal(portalBefore.commit, manifest.portal_commit, 'fixture manifest must match the probe checkout');
const expectedResponses = manifest.operation_receipts
  ? { operation_receipts: 53 }
  : { original_before_extensions: 40, management_reads: 16, closeout: 16, original_session_tail: 7 };
const expectedTotal = manifest.operation_receipts ? 53 : 79;
const responsesByPhase = Object.fromEntries(Object.keys(expectedResponses).map(name => [name, 0]));
let phase = Object.keys(expectedResponses)[0];
let requestsStarted = 0;
function browser() {
  const jar = new Map();
  return async function request(route, { method = 'GET', body, csrf = false, key, form, multipart, operationId, loseCommit = false, stallUpload = false } = {}) {
    const target = new URL(route, manifest.portal_origin);
    assert.equal(target.origin, manifest.portal_origin);
    const headers = { Cookie: [...jar].map(([k,v]) => `${k}=${v}`).join('; ') };
    let encoded;
    if (body !== undefined) { encoded=JSON.stringify(body); headers['Content-Type']='application/json'; }
    if (form !== undefined) { encoded=new URLSearchParams(form).toString(); headers['Content-Type']='application/x-www-form-urlencoded'; }
    if (multipart !== undefined) {
      const upload = new Request(target, { method: 'POST', body: multipart });
      encoded = Buffer.from(await upload.arrayBuffer());
      headers['Content-Type'] = upload.headers.get('content-type');
    }
    if (method !== 'GET') headers.Origin=target.origin;
    if (csrf) headers['X-CSRF-Token']=jar.get('__Host-ops-core-csrf') || '';
    if (key) headers['Idempotency-Key']=key;
    if (operationId) headers['Operation-Id']=operationId;
    if (loseCommit) headers['X-Fixture-Fault']='lose-business-commit';
    return await new Promise((resolve,reject) => {
      const requestPhase = phase;
      requestsStarted++;
      const req=https.request(target,{method,headers,agent,timeout:stallUpload ? 28000 : 10000},res=> {
        const chunks=[];res.on('data',c=>chunks.push(c));res.on('error',reject);res.on('end',()=> {
          for (const cookie of res.headers['set-cookie'] || []) {const [pair]=cookie.split(';');const i=pair.indexOf('=');jar.set(pair.slice(0,i),pair.slice(i+1));}
          const bytes=Buffer.concat(chunks);const raw=bytes.toString();let data;try{data=JSON.parse(raw);}catch{data=raw;}
          results.push({phase:requestPhase,method,path:target.pathname,status:res.statusCode});
          responsesByPhase[requestPhase]++;
          resolve({status:res.statusCode,headers:res.headers,data,bytes});
          if (stallUpload) req.destroy();
        });
      });req.on('timeout',()=>req.destroy(new Error('Bounded integration timeout')));req.on('error',reject);
      if (stallUpload) {
        // Forward the metadata and part of the file, then let Core's real body deadline elapse.
        req.write(encoded.subarray(0, -16));
      } else {
        req.end(encoded);
      }
    });
  };
}
async function login(subject) {
  const request=browser();assert.equal((await request('/api/core/v1/me')).status,401);
  const start=await request('/api/core/v1/auth/login');assert.equal(start.status,302);
  const loginURL=new URL(start.headers.location);assert.equal(loginURL.origin,manifest.portal_origin);
  assert.equal(loginURL.searchParams.get('code_challenge_method'),'S256');
  const prompt=await request(loginURL.href);assert.equal(prompt.status,200);
  const attempt=prompt.data.match(/name="attempt" value="([^"]+)"/)?.[1];assert.ok(attempt);
  const approved=await request(loginURL.pathname,{method:'POST',form:{attempt,subject}});assert.equal(approved.status,303);
  const callback=await request(approved.headers.location);
  if (subject==='unprovisioned') {assert.equal(callback.status,403);return request;}
  assert.equal(callback.status,302);assert.equal((await request('/api/core/v1/me')).status,200);
  // Original authorization code/state cannot be used twice.
  assert.equal((await request(approved.headers.location)).status,401);
  return request;
}
let failure;
const contractChecks=[];

function uploadForm(content, fields = {}, fileFirst = false) {
  const form = new FormData();
  const file = new Blob([content]);
  if (fileFirst) form.append('file', file, 'synthetic-contract.txt');
  for (const [name, value] of Object.entries({brand_id:'synthetic-a', module_id:'P1', application_id:'daily', ...fields})) {
    form.append(name, value);
  }
  if (!fileFirst) form.append('file', file, 'synthetic-contract.txt');
  return form;
}

function expectError(response, status, code, outcome = 'NOT_APPLIED') {
  assert.equal(response.status, status, code);
  assert.equal(response.data.error.code, code);
  assert.equal(response.data.error.outcome, outcome);
  assert.equal(response.data.error.retryable, false);
  assert.equal(typeof response.data.error.request_id, 'string');
  assert.ok(response.data.error.request_id);
}

async function checkUploadEdges(admin, employee, key, content, uploaded) {
  const send = (multipart, suffix, actor = admin, extra = {}) => actor('/api/core/v1/files', {
    method:'POST', multipart, key:`${key}-${suffix}`, csrf:true, ...extra,
  });
  expectError(await send(uploadForm(content, {}, true), 'file-first'), 422, 'VALIDATION_ERROR');
  expectError(await send(uploadForm(content), 'file-denied', employee), 403, 'PERMISSION_DENIED');
  expectError(await send(uploadForm(Buffer.alloc((10 << 20) + 1)), 'file-too-large'), 413, 'FILE_TOO_LARGE');

  const sameUpload = await send(uploadForm(content), 'file');
  assert.equal(sameUpload.status, 201);
  assert.deepEqual(sameUpload.data, uploaded);
  expectError(await send(uploadForm(Buffer.from('changed synthetic file')), 'file'), 409, 'IDEMPOTENCY_CONFLICT');

  const linked = {task_id:'fixture-task', previous_file_id:uploaded.file_id};
  const replacement = await send(uploadForm(content, linked), 'file-replacement');
  assert.equal(replacement.status, 201);
  assert.equal(replacement.data.version, 2);
  assert.equal(replacement.data.task_id, 'fixture-task');
  expectError(await send(uploadForm(content, linked), 'file-stale-version'), 409, 'REVISION_CONFLICT');
  expectError(await send(uploadForm(content), 'file-timeout', admin, {stallUpload:true}), 408, 'UPLOAD_TIMEOUT');
  contractChecks.push('/files (metadata before file; 403/408/409/413/422; original idempotent result)');
}

async function checkDownloadExpiry(admin, {authorizeRoute, authorizeBody, key, receipt, contentRoute, expectedHash}) {
  const remaining = Date.parse(receipt.expires_at) - Date.now();
  assert.ok(Number.isFinite(remaining) && remaining <= 61000, 'bounded Core authorization expiry');
  await delay(Math.max(0, remaining) + 150);
  expectError(await admin(contentRoute), 403, 'PERMISSION_DENIED');

  const replay = await admin(authorizeRoute, {method:'POST', body:authorizeBody, csrf:true, key});
  assert.equal(replay.status, 201);
  assert.deepEqual(replay.data, receipt, 'replay preserves original expired receipt');
  expectError(await admin(contentRoute), 403, 'PERMISSION_DENIED');
  expectError(await admin(authorizeRoute, {method:'POST', body:{...authorizeBody, reason:'changed synthetic reason'}, csrf:true, key}), 409, 'IDEMPOTENCY_CONFLICT');

  const fresh = await admin(authorizeRoute, {method:'POST', body:authorizeBody, csrf:true, key:`${key}-renewed`});
  assert.equal(fresh.status, 201);
  assert.notEqual(fresh.data.authorization_id, receipt.authorization_id);
  assert.ok(Date.parse(fresh.data.expires_at) > Date.parse(receipt.expires_at));
  const freshRoute = new URL(contentRoute, manifest.portal_origin);
  freshRoute.searchParams.set('authorization_id', fresh.data.authorization_id);
  const downloaded = await admin(freshRoute.href);
  assert.equal(downloaded.status, 200);
  assert.equal(createHash('sha256').update(downloaded.bytes).digest('hex'), expectedHash);
  contractChecks.push('/files/{id}/access-authorizations (actual expiry; same key cannot renew; new key explicit)');
}

async function checkUnknownWrite(admin, key) {
  const name = `Synthetic lost receipt ${key}`;
  const uncertain = await admin('/api/core/v1/employees', {method:'POST', body:{name}, key:`fixture-lost-receipt-${key}`, csrf:true});
  expectError(uncertain, 503, 'DEPENDENCY_UNAVAILABLE', 'UNKNOWN');
  const roster = await catalog(admin, '/employees', ['employee_id', 'name']);
  assert.equal(roster.items.filter(employee => employee.name === name).length, 1);
  contractChecks.push('/employees (real SQLite commit; lost receipt classified UNKNOWN; one write verified by readback)');
}
async function catalog(request, route, fields) {
  const response=await request('/api/core/v1'+route);
  assert.equal(response.status,200);
  assert.ok(Array.isArray(response.data.items));
  assert.ok(response.data.next_cursor===null || typeof response.data.next_cursor==='string');
  for(const row of response.data.items) for(const field of fields) assert.ok(Object.hasOwn(row,field),`${route}: ${field}`);
  contractChecks.push(route.replace(/([?&]cursor=)[^&]+/, '$1[redacted]'));
  return response.data;
}

async function checkManagementReads(admin, employee) {
  const openings = '/brands/synthetic-a/application-openings';
  const brandMember = '/employees/employee/brand-memberships';
  const moduleMembers = '/employees/employee/brands/synthetic-a/module-memberships';
  const prefix = '/api/core/v1';
  const memberFields = ['employee_id', 'brand_id', 'configured', 'active', 'brand_epoch', 'current_brand_access_epoch', 'effective', 'revision'];
  const openingFields = ['brand_id', 'application_id', 'module_id', 'application_active', 'configured', 'enabled', 'revision', 'brand_access_epoch'];

  const openingFirst = await catalog(admin, `${openings}?limit=1`, openingFields);
  assert.deepEqual(openingFirst.items, [{brand_id:'synthetic-a', application_id:'assets', module_id:'P2', application_active:true, configured:false, enabled:null, revision:null, brand_access_epoch:1}]);
  assert.equal(typeof openingFirst.next_cursor, 'string');
  const openingQuery = `?limit=1&cursor=${encodeURIComponent(openingFirst.next_cursor)}`;
  const wrongBrand = await admin(`${prefix}/brands/synthetic-b/application-openings${openingQuery}`);
  assert.equal(wrongBrand.status, 422);
  assert.equal(wrongBrand.data.error.code, 'CURSOR_INVALID');
  const openingSecond = await catalog(admin, openings + openingQuery, openingFields);
  assert.deepEqual(openingSecond.items, [{brand_id:'synthetic-a', application_id:'daily', module_id:'P1', application_active:true, configured:true, enabled:true, revision:1, brand_access_epoch:1}]);
  assert.equal(openingSecond.next_cursor, null);

  const memberA = await admin(`${prefix}${brandMember}?brand_id=synthetic-a`);
  assert.equal(memberA.status, 200);
  const configured = {employee_id:'employee', brand_id:'synthetic-a', configured:true, active:true, brand_epoch:1, current_brand_access_epoch:1, effective:true, revision:1};
  assert.deepEqual(memberA.data, configured);
  const memberB = await admin(`${prefix}${brandMember}?brand_id=synthetic-b`);
  assert.equal(memberB.status, 200);
  assert.deepEqual(memberB.data, {...configured, brand_id:'synthetic-b', current_brand_access_epoch:2, effective:false});
  const missingMember = await admin(`${prefix}/employees/admin/brand-memberships?brand_id=synthetic-a`);
  assert.equal(missingMember.status, 200);
  assert.deepEqual(missingMember.data, {...configured, employee_id:'admin', configured:false, active:null, brand_epoch:null, effective:false, revision:null});
  contractChecks.push('/employees/{id}/brand-memberships (single object, effective/stale/missing)');

  const moduleFirst = await catalog(admin, `${moduleMembers}?limit=2`, [...memberFields, 'module_id']);
  const unconfigured = {...configured, configured:false, active:null, brand_epoch:null, effective:false, revision:null};
  assert.deepEqual(moduleFirst.items, [{...configured, module_id:'P1'}, {...unconfigured, module_id:'P2'}]);
  assert.equal(typeof moduleFirst.next_cursor, 'string');
  const moduleQuery = `?limit=2&cursor=${encodeURIComponent(moduleFirst.next_cursor)}`;
  const wrongFilter = await admin(`${prefix}${moduleMembers}${moduleQuery}&module_id=P1`);
  assert.equal(wrongFilter.status, 422);
  assert.equal(wrongFilter.data.error.code, 'CURSOR_INVALID');
  const moduleSecond = await catalog(admin, moduleMembers + moduleQuery, [...memberFields, 'module_id']);
  assert.deepEqual(moduleSecond.items, [{...unconfigured, module_id:'P3'}, {...unconfigured, module_id:'P4'}]);
  assert.equal(moduleSecond.next_cursor, null);
  // Intentional negative case within the five-minute TTL. No normal pagination retries.
  const replay = await admin(`${prefix}${moduleMembers}${moduleQuery}`);
  assert.equal(replay.status, 409);
  assert.equal(replay.data.error.code, 'CURSOR_CONFLICT');
  contractChecks.push('management cursors (wrong brand/filter rejected; intentional duplicate rejected)');

  const anonymous = browser();
  for (const route of [openings, `${brandMember}?brand_id=synthetic-a`, moduleMembers]) {
    assert.equal((await anonymous(prefix + route)).status, 401);
    assert.equal((await employee(prefix + route)).status, 403);
  }
  contractChecks.push('A/B1/B2 (anonymous 401; ordinary employee 403)');
}
async function checkReceipts() {
  const prefix = '/api/core/v1';
  const deviceA = await login('admin');
  const deviceB = await login('admin');
  const outsider = await login('employee');
  const anonymous = browser();
  assert.equal((await anonymous(prefix + '/operations')).status, 401);
  const write = (method, body, operationId = randomUUID(), key = randomUUID()) => ({ method, body, operationId, key, csrf: true });
  const acknowledgement = mode => ({ method: 'PUT', body: { mode }, csrf: true });
  const employeeCreate = write('POST', { name: '回执提交回读验证' });
  const employees = prefix + '/employees';
  const operations = prefix + '/operations';
  expectError(await deviceA(employees, { ...employeeCreate, operationId: undefined }), 422, 'OPERATION_ID_REQUIRED');
  expectError(await deviceA(employees, { ...employeeCreate, csrf: false }), 403, 'CSRF_FAILED');
  const lost = await deviceA(employees, { ...employeeCreate, loseCommit: true });
  expectError(lost, 503, 'DEPENDENCY_UNAVAILABLE', 'UNKNOWN');
  const detail = operations + '/' + employeeCreate.operationId;
  const found = await deviceB(operations);
  assert.equal(found.status, 200);
  assert.equal(found.data.items.find(item => item.operation_id === employeeCreate.operationId)?.state, 'COMMITTED');
  const read = await deviceB(detail);
  assert.equal(read.status, 200);
  assert.equal(read.data.available_acknowledgement_mode, 'OBJECT_VERIFIED');
  assert.equal((await outsider(detail)).status, 404);
  expectError(await deviceB(employees, write('POST', { name: '合成并发拒绝' })), 409, 'OPERATION_GATE_OCCUPIED');
  const repeated = await deviceB(employees, employeeCreate);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.data.result_ref.id, read.data.result_ref.id);
  expectError(await deviceB(employees, { ...employeeCreate, body: { name: '异参重放' } }), 409, 'OPERATION_ID_CONFLICT');
  const object = (await deviceB(employees)).data.items.filter(row => row.employee_id === read.data.result_ref.id);
  assert.equal(object.length, 1);
  assert.equal(object[0].revision, read.data.result_ref.revision);
  const ack = await deviceB(detail + '/acknowledgement', acknowledgement('OBJECT_VERIFIED'));
  assert.equal(ack.status, 200);
  assert.equal(ack.data.acknowledgement_state, 'ACKNOWLEDGED');
  assert.equal((await deviceA(detail)).data.acknowledged_at, ack.data.acknowledged_at);
  assert.equal((await deviceA(operations)).data.items.length, 0);
  contractChecks.push('Independent HTTPS sessions recover a lost commit response and share one acknowledgement');

  const upload = new FormData();
  for (const [name, value] of Object.entries({ brand_id: 'synthetic-a', module_id: 'P1', application_id: 'daily' })) {
    upload.append(name, value);
  }
  const filename = '回执🧪%2F.txt';
  const data = new Blob(['synthetic multipart evidence']);
  upload.append('file', data, filename.replaceAll('%', '%25'));
  const uploadOperation = write('POST');
  const fileResponse = await deviceA(prefix + '/files', { ...uploadOperation, multipart: upload });
  assert.equal(fileResponse.status, 201);
  assert.equal(fileResponse.data.original_name, filename);
  const fileDetail = operations + '/' + uploadOperation.operationId;
  const fileReceipt = await deviceB(fileDetail);
  assert.equal(fileReceipt.status, 200);
  const fileMetadata = await deviceB(prefix + '/files/' + fileReceipt.data.result_ref.id + '/metadata?brand_id=synthetic-a');
  assert.equal(fileMetadata.status, 200);
  assert.equal(fileMetadata.data.version, fileReceipt.data.result_ref.version);
  assert.equal(fileMetadata.data.original_name, filename);
  assert.equal((await deviceB(fileDetail + '/acknowledgement', acknowledgement('OBJECT_VERIFIED'))).status, 200);
  contractChecks.push('Multipart UTF-8 and single percent decoding with immutable metadata readback');

  const meBefore = await deviceA(prefix + '/me');
  const demotion = write('PUT', { enabled: false, expected_revision: meBefore.data.revision, reason: '合成自撤超管验收' });
  const demoted = await deviceA(employees + '/admin/superadmin', demotion);
  assert.equal(demoted.status, 200);
  assert.equal(demoted.data.is_superadmin, false);
  const newSession = await login('admin');
  assert.equal((await newSession(employees)).status, 403);
  const own = await newSession(operations);
  assert.equal(own.status, 200);
  const ownReceipt = own.data.items.find(item => item.operation_id === demotion.operationId);
  assert.ok(ownReceipt);
  assert.equal(ownReceipt.available_acknowledgement_mode, 'OBJECT_VERIFIED');
  const me = await newSession(prefix + '/me');
  assert.equal(me.data.employee_id, ownReceipt.result_ref.id);
  assert.equal(me.data.revision, ownReceipt.result_ref.revision);
  assert.equal(me.data.is_superadmin, false);
  const selfPath = operations + '/' + demotion.operationId;
  assert.equal((await newSession(selfPath + '/acknowledgement', acknowledgement('OBJECT_VERIFIED'))).status, 200);
  assert.equal((await deviceA(selfPath)).data.acknowledgement_state, 'ACKNOWLEDGED');
  contractChecks.push('Self-demoted employee relogs, reads own receipt without superadmin rights, and acknowledges on another session');
}

try {
 if (manifest.operation_receipts) {
  await checkReceipts();
 } else {
  const admin=await login('admin');
  const me=await admin('/api/core/v1/me');assert.equal(me.status,200);
  assert.equal(me.data.employee_id,'admin');assert.equal(me.data.status,'ACTIVE');
  assert.equal(typeof me.data.is_superadmin,'boolean');assert.equal(typeof me.data.revision,'number');
  contractChecks.push('/me');
  await catalog(admin,'/employees',['employee_id','name','status','is_superadmin','revision']);
  await catalog(admin,'/admin/brands',['brand_id','name','status','access_epoch','revision']);
  await catalog(admin,'/applications',['application_id','module_id','name','active','actions','revision']);
  const grants=await catalog(admin,'/employees/employee/grants?brand_id=synthetic-a',['grant_id','employee_id','brand_id','actions','revision']);
  assert.equal(grants.items[0].grant_id,'grant-employee-a');
  assert.equal((await admin('/api/core/v1/employees',{method:'POST',body:{name:'Probe'},key:'probe-no-csrf'})).status,403);
  const key='probe-'+Date.now();const body={name:'合成集成员工'};
  const role=await admin('/api/core/v1/roles',{method:'POST',body:{name:'synthetic role',permissions:[{module_id:'P1',application_id:'daily',action:'view'}]},key:key+'-role',csrf:true});assert.equal(role.status,201);
  const roles=await catalog(admin,'/roles',['role_id','name','permissions','revision']);assert.equal(roles.items[0].role_id,role.data.role_id);
  const create=await admin('/api/core/v1/employees',{method:'POST',body,key,csrf:true});assert.equal(create.status,201);
  const replay=await admin('/api/core/v1/employees',{method:'POST',body,key,csrf:true});assert.equal(replay.status,201);assert.equal(create.data.employee_id,replay.data.employee_id);
  assert.equal((await admin('/api/core/v1/employees',{method:'POST',body:{name:'异参'},key,csrf:true})).status,409);
  const route='/api/core/v1/employees/'+encodeURIComponent(create.data.employee_id);
  assert.equal((await admin(route,{method:'PATCH',body:{name:'新版',expected_revision:create.data.revision,reason:'synthetic check'},key:key+'-update',csrf:true})).status,200);
  assert.equal((await admin(route,{method:'PATCH',body:{name:'旧版本',expected_revision:create.data.revision,reason:'synthetic stale check'},key:key+'-stale',csrf:true})).status,409);
  const employee=await login('employee');
  const brands=await catalog(employee,'/brands',['brand_id','name','status','access_epoch','revision']);assert.deepEqual(brands.items.map(x=>x.brand_id),['synthetic-a']);
  const apps=await catalog(employee,'/applications?brand_id=synthetic-a',['application_id','module_id','name','active','actions','revision']);assert.deepEqual(apps.items.map(x=>x.application_id),['daily']);
  assert.equal((await employee('/api/core/v1/admin/brands')).status,403);
  assert.equal((await employee('/api/core/v1/me/permissions?brand_id=synthetic-b')).status,404);
  const permissions=await employee('/api/core/v1/me/permissions?brand_id=synthetic-a');assert.equal(permissions.status,200);assert.deepEqual(permissions.data.permissions.map(x=>x.action),['view']);
  assert.equal(permissions.data.employee_id,'employee');assert.equal(permissions.data.brand_id,'synthetic-a');assert.equal(typeof permissions.data.authorization_revision,'number');
  contractChecks.push('/me/permissions?brand_id=synthetic-a');
  const content=Buffer.from('synthetic portal contract file\n');
  const uploaded=await admin('/api/core/v1/files',{method:'POST',multipart:uploadForm(content),csrf:true,key:key+'-file'});assert.equal(uploaded.status,201);
  const fileId=encodeURIComponent(uploaded.data.file_id);
  const expectedHash=createHash('sha256').update(content).digest('hex');assert.equal(uploaded.data.sha256,expectedHash);assert.equal(uploaded.data.version,1);
  const metadata=await admin(`/api/core/v1/files/${fileId}/metadata?brand_id=synthetic-a`);assert.equal(metadata.status,200);assert.equal(metadata.data.sha256,expectedHash);
  assert.equal(metadata.data.task_id, null);
  assert.equal((await admin(`/api/core/v1/files/${fileId}/metadata?brand_id=synthetic-b`)).status,404);
  const authorizeRoute = `/api/core/v1/files/${fileId}/access-authorizations`;
  const authorizeBody = {brand_id:'synthetic-a', operation:'DOWNLOAD', reason:'synthetic contract verification'};
  const authorized=await admin(authorizeRoute,{method:'POST',body:authorizeBody,csrf:true,key:key+'-download'});assert.equal(authorized.status,201);assert.ok(authorized.data.expires_at);
  const downloadRoute=`/api/core/v1/files/${fileId}/content?brand_id=synthetic-a&authorization_id=${encodeURIComponent(authorized.data.authorization_id)}`;
  const downloaded=await admin(downloadRoute);assert.equal(downloaded.status,200);assert.equal(createHash('sha256').update(downloaded.bytes).digest('hex'),expectedHash);
  assert.equal((await employee(downloadRoute)).status,403);
  contractChecks.push('/files (multipart)','/files/{id}/metadata','/files/{id}/access-authorizations','/files/{id}/content (hash; wrong brand/employee denied)');
  const audit=await catalog(admin,'/audit-events?brand_id=synthetic-a',['receipt_id','actor_id','brand_id','application_id','status']);assert.ok(audit.items.length>0);
  const statistics=await admin('/api/core/v1/statistics/usage');assert.equal(statistics.status,200);
  assert.ok(Array.isArray(statistics.data.items) && statistics.data.items.length>0);
  for(const row of statistics.data.items) for(const field of ['category','actor_id','brand_id','application_id','status','count']) assert.ok(Object.hasOwn(row,field));
  contractChecks.push('/statistics/usage (items; no pagination cursor)');
  phase = 'management_reads';
  await checkManagementReads(admin, employee);
  phase = 'closeout';
  await checkUploadEdges(admin, employee, key, content, uploaded.data);
  await checkUnknownWrite(admin, key);
  await checkDownloadExpiry(admin, {authorizeRoute, authorizeBody, key:key+'-download', receipt:authorized.data, contentRoute:downloadRoute, expectedHash});
  // These original session checks follow the extensions in execution order.
  phase = 'original_session_tail';
  assert.equal((await employee('/api/core/v1/auth/logout',{method:'POST',csrf:true})).status,200);
  assert.equal((await employee('/api/core/v1/me')).status,401);
  await login('unprovisioned');
 }
  assert.deepEqual(responsesByPhase, expectedResponses, 'completed responses per coverage phase');
  assert.equal(results.length, expectedTotal, 'total completed HTTPS responses');
  assert.equal(requestsStarted, results.length, 'all started requests completed');
} catch(error) {failure=error;}
agent.destroy();
let portalAfter;
try {
  portalAfter = portalCheckout();
  assert.deepEqual(portalAfter, portalBefore, 'Portal checkout must remain at the same clean commit');
} catch (error) {
  failure ??= error;
}
const counts = {
  requests_started: requestsStarted,
  responses_completed: results.length,
  responses_by_phase: responsesByPhase,
};
fs.mkdirSync(path.dirname(evidencePath),{recursive:true});
fs.writeFileSync(evidencePath,JSON.stringify({status:failure?'FAIL':'PASS',scope:'REAL_CORE_SYNTHETIC_OIDC_HTTPS_PROXY_NOT_COMPANY_UAC',portal_before:portalBefore,portal_after:portalAfter,source_commit:manifest.source_commit,portal_commit:manifest.portal_commit,binary_sha256:manifest.sha256,counts,contract_checks:contractChecks,checks:results,...(failure?{failure:String(failure)}:{})},null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({status:failure?'FAIL':'PASS',requests:results.length,evidence:evidencePath}));
if(failure) throw failure;
