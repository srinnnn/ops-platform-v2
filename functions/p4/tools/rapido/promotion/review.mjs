import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readRegistered} from './readonly.mjs';

const merchant = 'https://innoadmin.innourl.cn/inno/promotion_rule.php';
const stop = () => { throw new Error('商家查询轨迹不完整或超出只读范围，本次未出具结果。'); };

// Retain only request purpose and status. Never pass browser headers to P4.
export function checkTrace(events, scope, selected) {
  const detail = merchant + '?act=edit&rule_id=' + scope.rule_id;
  const expected = [['GET',detail]];
  if (selected) expected.push(['POST',merchant + '?act=goods_query']);
  expected.push(['GET',detail]);
  const requests = events.filter(e => e.method === 'Network.requestWillBeSent' &&
    new URL(e.params.request.url).origin === new URL(merchant).origin);
  if (requests.length !== expected.length) stop();
  return requests.map(({params},i) => {
    const [method, url] = expected[i];
    if (params.request.url !== url || params.request.method !== method || params.redirectResponse) stop();
    const result = events.find(e=>e.method === 'Network.responseReceived' && e.params.requestId === params.requestId);
    if (result?.params.response.status !== 200 || result.params.response.url !== url) stop();
    return {method, action:method === 'GET' ? 'edit' : 'goods_query', status:200};
  });
}

function inspect(data) {
  const windows = process.platform === 'win32';
  const script = fileURLToPath(new URL('./inspect_promotion.py', import.meta.url));
  return new Promise((resolve, reject) => {
    const failure = () => reject(new Error('未能完成本机复查，未生成活动结果。'));
    const child = execFile(windows ? 'py' : 'python3', [...(windows ? ['-3'] : []),'-I','-B','-X','utf8',script],
      {windowsHide:true,timeout:30000}, (error, stdout) => {
        if (error) return failure();
        try {
          const result = JSON.parse(stdout);
          if (result.error) return reject(new Error(result.error));
          if (result.report?.outcome !== 'UNKNOWN' || !result.digests?.before ||
              result.digests.before !== result.digests.after) return failure();
          resolve(result);
        } catch { failure(); }
      });
    child.stdin.on('error',failure);
    child.stdin.end(JSON.stringify(data));
  });
}

// Only an operator can supply the target. There is no inbound HTTP service
// or page-supplied scope. P4 checks the independent shared-brand registration.
export async function reviewPromotion(page, scope) {
  const {packet} = await readRegistered(page,scope).catch(stop);
  if (await page.url() !== merchant) stop();
  const requests = checkTrace(await page.events(), scope, packet.selection !== null);
  const observed = await inspect({scope,packet});
  return {...observed, requests};
}
