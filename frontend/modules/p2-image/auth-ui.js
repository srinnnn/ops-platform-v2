(async () => {
  const codes = new URL(location.href).searchParams.getAll('brand');
  if (codes.length !== 1 || !/^[a-z][a-z0-9]{1,15}$/i.test(codes[0])) return;
  const brand = codes[0].toUpperCase();
  const login = '/login?brand=' + encodeURIComponent(brand);
  const identity = (async () => {
    const response = await fetch('/auth/me?brand=' + encodeURIComponent(brand), {cache:'no-store'});
    if (response.status === 401) { location.assign(window.p2Path?.(login) ?? login); return null; }
    return response.ok ? response.json() : null;
  })().catch(() => null);
  window.workbenchCoreMode = identity.then(user => user?.enabled === true && user.auth_mode === 'core');
  const user = await identity;
  if (!user?.enabled) return;
  window.workbenchRole = user.shared_management ? 'admin' : user.role;
  if (user.role !== 'admin' && !user.shared_management) {
    if (window.workbenchPage === 'admin') {
      document.body.replaceChildren();
      const message = document.createElement('p'); message.textContent = '此页面需要管理员权限。';
      document.body.append(message);
      return;
    }
    document.getElementById('workbench-page-switch')?.remove();
    const allowed = ['text-search','image-search','huopan','collage','wireframe'];
    document.querySelectorAll('[data-tab]').forEach(button => {
      if (!allowed.includes(button.dataset.tab)) button.hidden = true;
    });
    for (const id of ['brand-add-button','brand-settings-button','huopan-import-btn','huopan-config-btn','huopan-delete-btn']) {
      const element = document.getElementById(id); if (element) element.hidden = true;
    }
    document.querySelector('[data-tab="text-search"]')?.click();
  }
  const bar = document.createElement('div');
  bar.style.cssText='display:flex;gap:16px;justify-content:flex-end;align-items:center;padding:8px 24px;background:#edf2fa;font:14px system-ui';
  const label = document.createElement('span');
  label.textContent = user.username + (user.role === 'admin' ? ' · 管理员' : ' · 同事账号');
  bar.append(label);
  if (user.portal_url) {
    const portal = document.createElement('a'); portal.href = user.portal_url; portal.textContent = '返回中台'; bar.append(portal);
  }
  if (!window.p2WorkbenchMounted) {
    const form = document.createElement('form'); form.method='post'; form.action='/auth/logout?brand=' + encodeURIComponent(brand);
    const button = document.createElement('button'); button.type='submit'; button.textContent='退出登录';
    form.append(button); bar.append(form);
  }
  document.body.prepend(bar);
})();
