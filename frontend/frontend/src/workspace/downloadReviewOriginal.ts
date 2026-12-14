import { apiFetch } from '../api/http.js';

const chunkSize = 8 * 1024 * 1024;
const maxSize = 20 * 1024 * 1024;
const incomplete = '原表下载不完整，请重新下载。';

export async function downloadReviewOriginal(source: string, expected: string, signal: AbortSignal): Promise<Blob> {
  let offset = 0;
  let total = 0;
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  do {
    signal.throwIfAborted();
    const end = Math.min(offset + chunkSize, total || maxSize) - 1;
    const response = await apiFetch(source, { signal, headers: { Range: 'bytes=' + offset + '-' + end } });
    if (response.status === 403) throw new Error('当前没有文件下载权限或授权已过期。');
    if (response.headers.get('Content-Type')?.split(';')[0] !== 'application/octet-stream' || !response.body) {
      throw new Error('文件内容暂不可用。');
    }
    const range = response.headers.get('Content-Range');
    const whole = response.status === 200 && offset === 0 && range === null;
    if (!whole) {
      const match = range?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (response.status !== 206 || !match) throw new Error(incomplete);
      const size = Number(match[3]);
      if (size <= offset || size > maxSize || (total && size !== total) ||
          Number(match[1]) !== offset || Number(match[2]) !== Math.min(end, size - 1)) throw new Error(incomplete);
      total = size;
    }
    const limit = whole ? maxSize : Math.min(end + 1, total);
    bytes ??= new Uint8Array(whole ? maxSize : total);
    const reader = response.body.getReader();
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (offset + value.length > limit) {
        await reader.cancel();
        throw new Error(incomplete);
      }
      bytes.set(value, offset);
      offset += value.length;
    }
    if (whole) total = offset;
    if (!offset || (!whole && offset !== limit)) throw new Error(incomplete);
  } while (offset < total);

  const file = bytes.subarray(0, total);
  const digest = await crypto.subtle.digest('SHA-256', file);
  const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  if (hash !== expected) throw new Error('下载的文件与任务原表不一致，请重新下载。');
  return new Blob([file], {type: 'application/octet-stream'});
}
