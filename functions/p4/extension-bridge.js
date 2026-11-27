// Import from an extension service worker after registering com.ops.p4.agent.
// Merchant cookies and raw evidence are never copied to this bridge.
export function persistP4Result(task, result, runtime = chrome.runtime) {
  if (!task || !result || task.task_id !== result.task_id || task.tool !== result.tool ||
      task.standard_sha256 !== result.standard_sha256) throw new Error('RESULT_BINDING_MISMATCH');
  return new Promise((resolve, reject) => {
    runtime.sendNativeMessage('com.ops.p4.agent', {op:'result',task_id:task.task_id,result}, reply => {
      if (runtime.lastError || !reply?.ok || reply.result?.persisted !== true)
        reject(new Error('P4_RESULT_NOT_PERSISTED'));
      else resolve(reply.result);
    });
  });
}
