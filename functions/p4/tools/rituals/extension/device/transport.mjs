// Same framing as CollectorSession. The native host owns credentials and lease checks.
const CHUNK = 192 * 1024;
const HASH = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
  byte => byte.toString(16).padStart(2, '0')).join('');

export async function transfer(task_id, op, packet) {
  const send = async (op, payload = {}) => {
    const reply = await chrome.runtime.sendNativeMessage('com.ops.p4.agent', {task_id, op, ...payload});
    if (!reply?.ok) throw Error('任务连接未确认');
    return reply.result;
  };
  let value;
  const data = new TextEncoder().encode(JSON.stringify({task_id, op, packet}));
  if (data.length > 384 * 1024) {
    const {upload_id} = await send('collector_upload_start', {size:data.length, sha256:await HASH(data)});
    for (let offset = 0; offset < data.length; offset += CHUNK) {
      const part = data.subarray(offset, offset + CHUNK);
      let text = '';
      for (let i = 0; i < part.length; i += 8192) text += String.fromCharCode(...part.subarray(i, i + 8192));
      const ack = await send('collector_upload_chunk', {upload_id, offset, data:btoa(text)});
      if (ack.offset !== offset + part.length) throw Error('传输中断');
    }
    value = await send('collector_upload_commit', {upload_id});
  } else {
    value = await send(op, packet ? {packet} : {});
  }
  if (!value?.collector_download) return value;
  const {size, download_id, sha256} = value.collector_download;
  if (!Number.isSafeInteger(size) || size <= 0 || size > 10 * 1024 * 1024) throw Error('清单大小异常');
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size;) {
    const ack = await send('collector_download_chunk', {download_id, offset});
    const block = Uint8Array.from(atob(ack.data), c => c.charCodeAt(0));
    if (!block.length || ack.offset !== offset + block.length) throw Error('清单未读全');
    bytes.set(block, offset);
    offset = ack.offset;
  }
  if (await HASH(bytes) !== sha256) throw Error('清单校验失败');
  return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
}
