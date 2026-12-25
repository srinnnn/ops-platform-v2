// Keep this function self-contained for the assembled classic content script.
export function installPortalBridge({
  origin, namespaces, maxPayloadBytes = 262144,
  targetWindow = globalThis.window, runtime = globalThis.chrome?.runtime
}) {
  const allowed = new Set(namespaces.filter(name =>
    typeof name === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(name)));
  if (!targetWindow || targetWindow !== targetWindow.top || !allowed.size ||
      !Number.isSafeInteger(maxPayloadBytes) || maxPayloadBytes < 0 ||
      !origin || origin === '*' || origin === 'null') return () => {};

  const encoder = new TextEncoder();
  let active = true;
  async function receive(event) {
    if (!active || event.source !== targetWindow || event.origin !== origin ||
        event.data?.kind !== 'OPS_WORKSTATION_RPC_V1') return;
    const {requestId, namespace, action, payload} = event.data;
    if (typeof requestId !== 'string' || !requestId.trim() || !allowed.has(namespace) ||
        typeof action !== 'string' || !action.trim()) return;
    try {
      if (payload !== undefined && encoder.encode(JSON.stringify(payload)).length > maxPayloadBytes) return;
    } catch { return; }

    const result = {kind: 'OPS_WORKSTATION_RPC_RESULT_V1', requestId, namespace, ok: false};
    try {
      const response = await runtime.sendMessage({kind: 'ops-collector-rpc-v1', namespace, action, payload});
      if (response?.ok === true) {
        result.ok = true;
        result.data = response.data;
      } else {
        result.error = response?.error === 'DEVICE_BINDING_REQUIRED'
          ? 'DEVICE_BINDING_REQUIRED' : 'MODULE_EXECUTION_FAILED';
      }
    } catch {
      result.error = 'MODULE_EXECUTION_FAILED';
    }
    if (active && targetWindow === targetWindow.top) targetWindow.postMessage(result, origin);
  }
  targetWindow.addEventListener('message', receive);
  return () => {
    if (!active) return;
    active = false;
    targetWindow.removeEventListener('message', receive);
  };
}
