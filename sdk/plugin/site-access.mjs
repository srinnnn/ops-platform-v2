export const siteAccess = 'ops-site-access-v1';

function exactOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/[a-zA-Z0-9.-]{1,253}\/\*$/.test(value)) return false;
  return value.slice(8, -2).split('.').every(label =>
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label));
}

export function siteHandler(modules, permissions) {
  const sites = new Map();
  for (const module of modules) {
    for (const {id, label, origins} of module.sites ?? []) {
      if (typeof id !== 'string' || !id.trim() || sites.has(id) ||
          typeof label !== 'string' || !label.trim() || !Array.isArray(origins) ||
          !origins.length || !Array.from(origins).every(exactOrigin)) throw Error('INVALID_OR_DUPLICATE_SITE');
      sites.set(id, {id, label, origins: [...origins]});
    }
  }
  const status = async site => ({...site, granted: await permissions.contains({origins: site.origins})});
  return async message => {
    if (message.action === 'list' && Object.keys(message).length === 2)
      return Promise.all(Array.from(sites.values(), status));
    const site = sites.get(message.siteId);
    if (message.action !== 'request' || !site || Object.keys(message).length !== 3)
      throw Error('INVALID_SITE_REQUEST');
    await permissions.request({origins: site.origins});
    return status(site);
  };
}

export function createSiteAccessClient(runtime = globalThis.chrome.runtime) {
  async function send(message) {
    const result = await runtime.sendMessage({kind: siteAccess, ...message});
    if (result?.ok !== true) throw Error('SITE_ACCESS_FAILED');
    return result.data;
  }
  return Object.freeze({
    list: () => send({action: 'list'}),
    request: siteId => send({action: 'request', siteId})
  });
}
