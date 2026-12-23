import { connection, origin, validEmployee } from './connection.mjs';
import { versionPattern } from './release.mjs';
import { vault } from './vault.mjs';

const alarm = 'ops-platform-device-check';
const installed = new WeakSet();
const actions = ['view', 'cancel', 'connect', 'check', 'pause', 'resume', 'revoke', 'clear'];
const controls = 'ops-device-control-v1';
const owner = 'ops-device-owner-v1';
const changed = 'workstation-device-changed';

export function installWorker(browser = globalThis.chrome) {
  const {runtime, alarms, tabs} = browser;
  if (installed.has(runtime)) return;
  const {version, options_ui: options} = runtime.getManifest();
  if (!versionPattern.test(version) || !options?.page || options.open_in_tab !== true)
    throw Error('请使用三段式扩展版本号，并将扩展选项配置为在标签页打开。');
  const page = runtime.getURL(options.page);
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

  runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
        sender.tab.pendingUrl || sender.url !== sender.tab.url) return false;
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
