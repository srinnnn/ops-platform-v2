import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('./anf_preview_worker.py', import.meta.url));
const defaultFunctions = fileURLToPath(new URL('../../../functions/', import.meta.url));
const samplePrefix = '/__fixture/anf/';

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
function writeJson(path, value) {
  writeFileSync(path + '.tmp', JSON.stringify(value));
  renameSync(path + '.tmp', path);
}
async function compute(args) {
  const env = { PYTHONPATH: resolve(process.env.WORKSTATION_ANF_FUNCTIONS || defaultFunctions) };
  for (const key of ['PATH','SYSTEMROOT','TEMP','TMP','TMPDIR','WINDIR','LOCALAPPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const {stdout} = await run(process.env.WORKSTATION_ANF_PYTHON || 'python',
    ['-B', '-X', 'utf8', worker, ...args], {env, windowsHide:true, timeout:60000, maxBuffer:2_000_000});
  return JSON.parse(stdout);
}

async function matchesSample(req, sample) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256_000) return false;
    chunks.push(chunk);
  }
  try {
    const data = await new Response(Buffer.concat(chunks), {headers:{'content-type':req.headers['content-type'] || ''}}).formData();
    if ([...data.keys()].length !== 1 + Object.keys(sample.files).length ||
        !isDeepStrictEqual(JSON.parse(data.get('manifest')), sample.manifest)) return false;
    for (const [slot, encoded] of Object.entries(sample.files)) {
      const file = data.get(slot);
      if (!file || typeof file === 'string' || !Buffer.from(await file.arrayBuffer()).equals(Buffer.from(encoded,'base64'))) return false;
    }
    return true;
  } catch { return false; }
}

export function createAnfPreview({storePath, brandId='store-anf'}) {
  const base = '/p1/' + encodeURIComponent(brandId) + '/p1-anf-hco-daily-report/api/daily-reports';
  const samplePath = storePath + '.sample.json';
  let samplePromise;
  function sample() {
    if (!samplePromise) samplePromise = (async () => {
      const cached = readJson(samplePath, null);
      if (cached) return cached;
      const generated = await compute(['sample']);
      writeJson(samplePath, generated);
      return generated;
    })().catch(error => { samplePromise = undefined; throw error; });
    return samplePromise;
  }
  const records = readJson(storePath, []);
  const pending = new Map();
  async function handle(req,res,url,json,{employee,canExecute,denied,signedOut}) {
    const path = url.pathname;
    if (!(path === base || path.startsWith(base + '/') || path.startsWith(samplePrefix))) return false;
    const reply = (body, status=200) => { json(body, status); return true; };
    if (signedOut || !employee) return reply({detail:'请先登录。'},401);
    if (denied) return reply({detail:'当前账号没有 ANF 日报查看权限。'},403);
    try {
      if (path.startsWith(samplePrefix) && req.method === 'GET') {
        const data = await sample();
        const name = path.slice(samplePrefix.length);
        if (name === 'manifest.json') return reply(data.manifest);
        const slot = name.replace(/\.xlsx$/, '');
        if (name !== slot + '.xlsx' || !Object.hasOwn(data.files, slot)) return reply({detail:'样表不存在。'},404);
        res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition':'attachment; filename="ANF-' + slot + '.xlsx"'});
        res.end(Buffer.from(data.files[slot],'base64'));
        return true;
      }
      const mine = records.filter(entry => entry.employee === employee);
      if (req.method === 'GET') {
        if (path === base) return reply({items:mine.slice(-20).reverse().map(entry => entry.row)});
        const entry = mine.find(entry => base + '/' + entry.row.task_id === path);
        return entry ? reply(entry.row) : reply({detail:'任务不存在。'},404);
      }
      if (req.method !== 'POST' || path !== base) return reply({detail:'没有此操作。'},405);
      if (!canExecute) return reply({detail:'当前账号没有创建权限。'},403);
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[a-zA-Z0-9][A-Za-z0-9_-]{0,79}$/.test(key)) return reply({detail:'提交编号无效。'},422);
      if (!await matchesSample(req, await sample())) return reply({detail:'本机验收只接受同页的五份合成样表及对应清单。'},422);
      const existing = records.find(entry => entry.employee === employee && entry.key === key);
      if (existing) return reply(existing.row);
      const token = JSON.stringify([employee,key]);
      if (!pending.has(token)) pending.set(token, compute(['run',samplePath,employee,key]).then(row => {
        const next = {employee,key,row};
        writeJson(storePath,[...records,next]);
        records.push(next);
        return row;
      }).finally(() => pending.delete(token)));
      return reply(await pending.get(token));
    } catch (error) {
      console.error('ANF 本机验收失败', error.code || error.name);
      return reply({detail:'本机 ANF 计算服务暂不可用，请核对预览的 Python 环境。'},503);
    }
  }
  handle.timingRows = () => records.map(({row}) => ({
    brand: brandId, timing: row.timing, executionFinishedAt: row.executionFinishedAt,
    deliveryFinishedAt: row.deliveryFinishedAt,
  }));
  return handle;
}
