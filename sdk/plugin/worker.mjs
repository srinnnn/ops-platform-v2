import { connection, origin, validEmployee } from './connection.mjs';
import { versionPattern } from './release.mjs';
import { siteAccess, siteHandler } from './site-access.mjs';
import { vault } from './vault.mjs';

const alarm = 'ops-platform-device-check';
const installed = new WeakSet();
const actions = ['view', 'cancel', 'connect', 'check', 'pause', 'resume', 'revoke', 'clear'];
const controls = 'ops-device-control-v1';
const owner = 'ops-device-owner-v1';
const changed = 'workstation-device-changed';

export function installWorker(browser = globalThis.chrome, options = {}) {
  const {runtime, alarms, tabs} = browser;
  if (installed.has(runtime)) return;
  const collectors = new Map();
  for (const module of options.modules ?? []) {
    const name = module?.namespace;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{1,31}$/.test(name) ||
        collectors.has(name) || typeof module.handleMessage !== 'function')
      throw Error('INVALID_OR_DUPLICATE_COLLECTOR_MODULE');
    collectors.set(name, module);
  }
  const handleSite = siteHandler(collectors.values(), browser.permissions);
  const {version, options_ui} = runtime.getManifest();
  if (!versionPattern.test(version) || !options_ui?.page || options_ui.open_in_tab !== true)
    throw Error('请使用三段式扩展版本号，并将扩展选项配置为在标签页打开。');
  const page = runtime.getURL(options_ui.page);
  async function schedule(enabled) {
    const current = await alarms.get(alarm);
    if (!enabled) {
      if (current) await alarms.clear(alarm);
    } else if (current?.periodInMinutes !== 0.5) {
      await alarms.create(alarm, {periodInMinutes: 0.5});
    }
  }
  const run = connection({
    store: vault, schedule, version,
    openTab: url => tabs.create({url}),
    notify: () => {
      // Missing or closed options pages cannot block a change of operator.
      void Promise.resolve().then(() => runtime.sendMessage({kind: changed})).catch(() => {});
    }
  });
  const wake = () => { void run('tick'); };
  runtime.onStartup.addListener(wake);
  runtime.onInstalled.addListener(wake);
  alarms.onAlarm.addListener(event => { if (event.name === alarm) wake(); });

  async function dispatch(module, request, tabId) {
    try {
      if (module.requiresDeviceBinding && (await run('view')).mode !== 'active')
        return {ok: false, error: 'DEVICE_BINDING_REQUIRED'};
      const data = await module.handleMessage(request, {tabId, origin});
      return {ok: true, data};
    } catch {
      return {ok: false, error: 'MODULE_EXECUTION_FAILED'};
    }
  }

  runtime.onMessage.addListener((message, sender, reply) => {
    if (sender?.id !== runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
        sender.tab.pendingUrl || sender.url !== sender.tab.url) return false;
    if (message?.kind === 'ops-collector-rpc-v1') {
      const {namespace, action, payload} = message;
      const module = collectors.get(namespace);
      if (!module || sender.origin !== origin || !sender.url?.startsWith(origin + '/') ||
          typeof action !== 'string' || !action.trim() ||
          Object.keys(message).some(key => !['kind', 'namespace', 'action', 'payload'].includes(key))) return false;
      void dispatch(module, {namespace, action, payload}, sender.tab.id).then(reply);
      return true;
    }
    if (message?.kind === siteAccess) {
      if (sender.url !== page) return false;
      void handleSite(message).then(data => reply({ok: true, data}),
        () => reply({ok: false, error: 'SITE_ACCESS_FAILED'}));
      return true;
    }
    if (message?.kind === owner) {
      if (sender.origin !== origin || !sender.url?.startsWith(origin + '/') ||
          Object.keys(message).length !== 2 || !validEmployee(message.employee_id)) return false;
      // The workspace can invalidate a displaced registration, never inspect it.
      void run('owner', message.employee_id).then(() => reply({ok: true}));
      return true;
    }
    if (sender.url !== page || message?.kind !== controls || !actions.includes(message.action) ||
        Object.keys(message).some(key => !['kind', 'action', 'handle'].includes(key)) ||
        (message.handle !== undefined && typeof message.handle !== 'string')) return false;
    void run(message.action, message.handle).then(reply);
    return true;
  });
  installed.add(runtime);
}

export function createDeviceClient(runtime = globalThis.chrome.runtime) {
  const client = {};
  for (const action of actions) {
    client[action] = async handle => {
      try {
        const result = await runtime.sendMessage({kind: controls, action, ...(handle === undefined ? {} : {handle})});
        if (result?.state && result.mode) return result;
      } catch { /* The worker may be restarting. Never replay a change here. */ }
      return {state: 'unavailable', mode: 'unknown'};
    };
  }
  client.onChange = listener => {
    const receive = (message, sender) => {
      if (sender.id === runtime.id && !sender.tab && message?.kind === changed) listener();
    };
    runtime.onMessage.addListener(receive);
    return () => runtime.onMessage.removeListener(receive);
  };
  return Object.freeze(client);
}
