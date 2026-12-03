import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function textField(value) {
  return typeof value === 'string' && [...value.trim()].length <= 2000;
}
function visible({owner, ...row}) { return row; }
function load(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
export async function handleFeedback(req, url, json, {employee, isAdmin, denied, signedOut, csrf, origin, feedbackApplications, store}) {
  const route = url.pathname.match(/^\/api\/core\/v1\/(me|admin)\/feedback(?:\/([^/]+))?$/);
  if (!route) return false;
  function send(status, body) { json(body, status); return true; }
  function error(status, code) { return send(status, {error:{code}}); }
  if (signedOut) return error(401, 'UNAUTHENTICATED');
  const [, scope, id] = route;
  if (denied || (scope === 'admin' && !isAdmin)) return error(403, 'PERMISSION_DENIED');
  try {
    if (req.method === 'GET' && scope === 'me' && id === 'applications') {
      const brandId = url.searchParams.get('brand_id');
      if (!brandId || [...url.searchParams].length !== 1) return error(422,'VALIDATION_ERROR');
      const targets = feedbackApplications(brandId,isAdmin);
      if (!targets) return error(403,'PERMISSION_DENIED');
      return send(200,{items:targets.map(t => ({application_id:t.application_id,name:t.application_name}))});
    }
    if (req.method === 'GET' && !id) {
      const rows = load(store).filter(row => scope === 'admin' || row.owner === employee);
      const cursor = url.searchParams.get('cursor');
      const start = cursor ? rows.findIndex(row => row.id === cursor) + 1 : 0;
      if (cursor && !start) return error(422, 'VALIDATION_ERROR');
      const page = rows.slice(start, start + 50);
      return send(200, {items:page.map(visible),next_cursor:start + page.length < rows.length ? page.at(-1).id : ''});
    }
    const creating = scope === 'me' && !id && req.method === 'POST';
    if (!creating && !(scope === 'admin' && id && req.method === 'PATCH')) return error(405, 'METHOD_NOT_ALLOWED');
    if (req.headers.origin !== origin || req.headers['x-csrf-token'] !== csrf) return error(403, 'CSRF_FAILED');
    let body;
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 32768) return error(413,'PAYLOAD_TOO_LARGE');
      chunks.push(chunk);
    }
    try { body = JSON.parse(Buffer.concat(chunks)); } catch { return error(422,'VALIDATION_ERROR'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return error(422,'VALIDATION_ERROR');
    const rows = load(store);
    let row;
    if (creating) {
      const scoped = Object.hasOwn(body,'brand_id') || Object.hasOwn(body,'application_id');
      const validId = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
      if (scoped && (!validId(body.brand_id) || !validId(body.application_id))) return error(422,'VALIDATION_ERROR');
      if (Object.keys(body).length !== (scoped ? 5 : 3) || !uuid.test(body.id) || !['problem','suggestion'].includes(body.category) ||
          !textField(body.content) || !body.content.trim()) return error(422,'VALIDATION_ERROR');
      const content = body.content.trim();
      row = rows.find(r => r.id === body.id);
      if (row) {
        if (row.owner !== employee || row.category !== body.category || row.content !== content ||
            (row.brand_id || '') !== (body.brand_id || '') || (row.application_id || '') !== (body.application_id || '')) return error(409,'IDEMPOTENCY_CONFLICT');
        return send(200, visible(row));
      }
      const target = scoped ? feedbackApplications(body.brand_id,isAdmin)?.find(app => app.application_id === body.application_id) : {};
      if (!target) return error(403,'PERMISSION_DENIED');
      row = {...target,owner:employee,id:body.id,category:body.category,content,status:'new',reply:'',created_at:new Date().toISOString()};
      rows.unshift(row);
    } else {
      if (Object.keys(body).length !== 2 || !['reviewing','resolved'].includes(body.status) || !textField(body.reply) || !body.reply.trim())
        return error(422,'VALIDATION_ERROR');
      row = rows.find(r => r.id === id);
      if (!row) return error(404,'RESOURCE_NOT_FOUND');
      const reply = body.reply.trim();
      if (row.status === body.status && row.reply === reply) return send(200, visible(row));
      if (row.status === 'resolved' || row.status === body.status) return error(409,'REVISION_CONFLICT');
      Object.assign(row, {status:body.status,reply});
    }
    writeFileSync(store + '.tmp', JSON.stringify(rows), {flush:true});
    renameSync(store + '.tmp', store);
    return send(200, visible(row));
  } catch { return error(500,'INTERNAL_ERROR'); }
}
