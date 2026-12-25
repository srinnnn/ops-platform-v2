export const siteAccess = 'ops-site-access-v1';

function exactOrigin(value) {
  if (typeof value !== 'string' || !/^https:\/\/[a-zA-Z0-9.-]{1,253}\/\*$/.test(value)) return false;
  return value.slice(8, -2).split('.').every(label =>
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label));
}

function verifiedOrigins({id, label, origins}, sites) {
  if (typeof id !== 'string' || !id.trim() || sites.has(id) ||
      typeof label !== 'string' || !label.trim() || !Array.isArray(origins) ||
      !origins.length || !Array.from(origins).every(exactOrigin)) throw Error('INVALID_OR_DUPLICATE_SITE');
  return [...origins];
}

export function siteHandler(modules, permissions) {
  const sites = new Map();
  for (const module of modules) {
    for (const site of module.sites ?? []) {
      sites.set(site.id, {id: site.id, label: site.label, origins: verifiedOrigins(site, sites)});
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

export function createSiteAccessClient(runtime = globalThis.chrome?.runtime, permissions = globalThis.chrome?.permissions) {
  let originsById = new Map();
  async function send(message) {
    const result = await runtime.sendMessage({kind: siteAccess, ...message});
    if (result?.ok !== true) throw Error('SITE_ACCESS_FAILED');
    return result.data;
  }
  async function list() {
    try {
      const sites = await send({action: 'list'});
      const next = new Map();
      if (typeof permissions?.request === 'function') {
        for (const site of sites) next.set(site.id, verifiedOrigins(site, next));
      }
      originsById = next;
      return sites;
    } catch (error) {
      originsById.clear();
      throw error;
    }
  }
  async function request(siteId) {
    if (typeof permissions?.request !== 'function') return send({action: 'request', siteId});
    const origins = originsById.get(siteId);
    if (!origins) throw Error('INVALID_SITE_REQUEST');
    // MV3 requires the prompt to start in the click handler, before any IPC or await.
    await permissions.request({origins: [...origins]});
    const status = (await list()).find(site => site.id === siteId);
    if (!status) throw Error('INVALID_SITE_REQUEST');
    return status;
  }
  return Object.freeze({list, request});
}
