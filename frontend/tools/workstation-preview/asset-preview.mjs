import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export async function searchPreviewAssets(sku) {
  if (typeof sku !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(sku)) {
    throw new RangeError('请输入有效的货号');
  }
  const python = process.env.WORKSTATION_P2_PYTHON;
  const backend = process.env.WORKSTATION_P2_BACKEND;
  if (!python || !backend) throw new Error('本机 P2 查询服务未配置');
  const script = fileURLToPath(new URL('./asset-preview.py', import.meta.url));
  return new Promise((resolve, reject) => {
    const args = ['-I', '-B', '-X', 'utf8', script, backend];
    const child = execFile(python, args, {timeout:15000, windowsHide:true}, (error, output) => {
      if (error) return reject(new Error('P2 素材查询服务暂不可用'));
      try { resolve(JSON.parse(output)); }
      catch { reject(new Error('P2 素材查询响应无效')); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify({sku}));
  });
}
