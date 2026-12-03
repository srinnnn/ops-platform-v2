import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const base = '/p1/f394db42f21dc0b14546113c6bad3224/p1-biore-daily-report/';
const inputs = ['core.xlsx', 'rank.xlsx', 'orders.xlsx', 'children.xlsx'];
async function engine(action) {
  const windows = process.platform === 'win32';
  const configured = process.env.WORKSTATION_DAILY_PYTHON;
  const src = process.env.WORKSTATION_DAILY_SRC || fileURLToPath(new URL('../../../functions/biore-daily-report后端/src/', import.meta.url));
  const args = [...(!configured && windows ? ['-3'] : []), '-I', '-B',
    fileURLToPath(new URL('./daily-synthetic.py', import.meta.url)), action, src];
  const { stdout } = await execute(configured || (windows ? 'py' : 'python3'), args,
    { timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout);
}

function csrfMatches(req) {
  const tokens = (req.headers.cookie || '').split(/;\s*/).filter(v => v.startsWith('__Host-ops-core-csrf='));
  return tokens.length === 1 && Boolean(req.headers['x-csrf-token']) &&
    tokens[0].slice('__Host-ops-core-csrf='.length) === req.headers['x-csrf-token'];
}

async function matchesSamples(req, samples) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024) return false;
    chunks.push(chunk);
  }
  const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] || '' } }).formData();
  if (form.get('report_date') !== '2035-01-08' || [...form.keys()].length !== 7) return false;
  for (const [field, names] of [['template', ['template.xlsx']], ['page_input', ['page.json']], ['inputs', inputs]]) {
    const files = form.getAll(field);
    if (files.length !== names.length || new Set(files.map(f => f.name)).size !== names.length) return false;
    for (const file of files) {
      if (!names.includes(file.name) || !Buffer.from(await file.arrayBuffer()).equals(Buffer.from(samples[file.name], 'base64'))) return false;
    }
  }
  return true;
}

const publicRun = ({ job_id, report_date, created_at, state, issues, artifacts, timing }) => ({
  job_id, report_date, created_at, state, issues, timing, downloads: Object.fromEntries(Object.keys(artifacts).map(kind => [kind, true])),
});

export function createDailyPreview({ storePath }) {
  let jobs = [];
  try { jobs = JSON.parse(readFileSync(storePath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const inflight = new Map(), grants = new Map();
  let samples;
  async function handle(req, res, url, json, { employee, canExecute, denied, signedOut }) {
    const fail = (status, detail) => json({ detail }, status);
    if (signedOut || !employee) return fail(401, '请先登录。');
    if (denied) return fail(403, '当前账号无日报查看权限。');
    if (!url.pathname.startsWith(base)) return fail(404, '日报不存在。');
    const path = url.pathname.slice(base.length);
    if (req.method === 'POST' && !csrfMatches(req)) return fail(403, '请刷新日报页面后重试。');
    try {
      if (req.method === 'GET' && path.startsWith('samples/')) {
        samples ??= await engine('samples');
        const name = path.slice(8);
        if (!Object.hasOwn(samples, name)) return fail(404, '样表不存在。');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="'+name+'"' });
        return res.end(Buffer.from(samples[name], 'base64'));
      }
      if (path === 'api/runs' && req.method === 'GET') return json(jobs.filter(j => j.employee === employee).map(publicRun));
      if (path === 'api/runs' && req.method === 'POST') {
        if (!canExecute) return fail(403, '当前账号无日报执行权限。');
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !key.trim() || key.length > 128) return fail(400, '缺少有效提交编号。');
        samples ??= await engine('samples');
        try {
          if (!await matchesSamples(req, samples)) return fail(422, '仅支持验收样表和 2035-01-08。');
        } catch { return fail(422, '请使用完整的合成样表。'); }
        const prior = jobs.find(j => j.key === key && j.employee === employee);
        if (prior) return json(publicRun(prior), 202);
        const id = JSON.stringify([employee, key]);
        if (!inflight.has(id)) {
          const createdAt = new Date();
          inflight.set(id, engine('run').then(result => {
            const job = { ...result, employee, key, job_id: randomUUID(), created_at:createdAt.toISOString(), deliveryFinishedAt:new Date().toISOString(), report_date: '2035-01-08' };
            job.timing = {executionMs:result.executionMs, deliveryMs:Date.parse(job.deliveryFinishedAt) - createdAt.getTime()};
            const next = [job, ...jobs];
            writeFileSync(storePath + '.tmp', JSON.stringify(next));
            renameSync(storePath + '.tmp', storePath);
            jobs = next;
            return job;
          }).finally(() => inflight.delete(id)));
        }
        return json(publicRun(await inflight.get(id)), 202);
      }
      const match = path.match(/^api\/runs\/([\w-]+)(?:\/files\/(manifest|exceptions)(\/access-authorizations)?)?$/);
      const job = match && jobs.find(j => j.job_id === match[1] && j.employee === employee);
      if (!job) return fail(404, '未找到任务。');
      if (!match[2] && req.method === 'GET') return json(publicRun(job));
      if (match[3] && req.method === 'POST') {
        const id = randomUUID();
        grants.set(id, { job, kind: match[2], expires: Date.now() + 60000 });
        return json({ authorization_id: id });
      }
      if (match[2] && !match[3] && req.method === 'GET') {
        const grant = grants.get(url.searchParams.get('authorization_id'));
        if (grant?.job !== job || grant.kind !== match[2] || grant.expires <= Date.now()) return fail(403, '请重新申请下载。');
        const name = match[2] === 'manifest' ? 'manifest.json' : 'exceptions.xlsx';
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''"+name });
        return res.end(Buffer.from(job.artifacts[match[2]], 'base64'));
      }
      return fail(405, '不支持此操作。');
    } catch { return fail(503, '本机日报引擎不可用，请检查预览包的 Python 环境。'); }
  };
  return Object.assign(handle, {timingRows: () => jobs.map(({timing,executionFinishedAt,deliveryFinishedAt}) => ({
    brand:base.split('/')[2], timing, executionFinishedAt, deliveryFinishedAt,
  })),snapshot: () => jobs.map(({created_at,state}) => ({created_at,state}))});
}
