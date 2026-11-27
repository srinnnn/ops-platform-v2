// The gateway serves this module and the API under the same brand/application path.
export function createClient(moduleUrl, fetcher, cookie) {
  const base = new URL("./api/", moduleUrl);
  async function request(path, options = {}) {
    const headers = new Headers(options.headers);
    if (options.method === "POST") {
      const entry = cookie().split(/;\s*/).find(value => value.startsWith("__Host-ops-core-csrf="));
      if (!entry) throw new Error("登录验证已过期，请返回 Portal 重新登录。");
      headers.set("X-CSRF-Token", decodeURIComponent(entry.slice(entry.indexOf("=") + 1)));
    }
    const response = await fetcher(new URL(path, base), {
      ...options, headers, credentials: "same-origin", redirect: "error", cache: "no-store",
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const message = body.notice?.summary || (typeof body.detail === "string" && body.detail);
      const error = new Error(message || `请求失败（${response.status}）`);
      error.status = response.status;
      error.code = body.detail;
      throw error;
    }
    return response;
  }
  return {
    async resumeDictionary(jobId) {
      return (await request("runs/" + encodeURIComponent(jobId) + "/dictionary/resume", {method: "POST"})).json();
    },
    async resume(jobId) {
      return (await request("runs/" + encodeURIComponent(jobId) + "/resume", {method: "POST"})).json();
    },
    async list() { return (await request("runs")).json(); },
    async submit(form, key) {
      return (await request("runs", {method: "POST", body: form, headers: {"Idempotency-Key": key}})).json();
    },
    async download(jobId, kind) {
      const file = `runs/${encodeURIComponent(jobId)}/files/${encodeURIComponent(kind)}`;
      const grant = () => request(file + "/access-authorizations", {method: "POST"});
      let response;
      try {
        response = await grant();
      } catch (error) {
        if (error.status !== 409 || error.code !== "CORE_FILE_PUBLICATION_PENDING") throw error;
        await request(file + "/publish", {method: "POST"});
        response = await grant();
      }
      const {authorization_id: id} = await response.json();
      if (typeof id !== "string" || !id) throw new Error("未收到文件下载授权，请重试。");
      return request(file + "?" + new URLSearchParams({authorization_id: id}));
    },
  };
}

// A failed or interrupted POST retains its key, including after a page reload.
export function submissionIntent(storage, scope, uuid) {
  const name = "biore-create:" + scope;
  return {
    get() {
      let key = storage.getItem(name);
      if (!key) {
        key = uuid();
        storage.setItem(name, key);
      }
      return key;
    },
    clear() { storage.removeItem(name); },
  };
}
