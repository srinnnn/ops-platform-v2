/* Separate user/admin entry points, sharing existing data and API implementations. */
(() => {
  const url = new URL(location.href);
  const admin = url.pathname.replace(/\/$/, '') === '/admin' || url.searchParams.get('view') === 'admin';
  if (admin && url.pathname !== '/admin/') {
    url.pathname = '/admin/';
    url.searchParams.delete('view');
    location.replace(url.pathname + url.search + url.hash);
  }
  window.workbenchPage = admin ? 'admin' : 'user';
  document.documentElement.dataset.workbenchPage = window.workbenchPage;
  window.initializeWorkbenchPage = () => {
    const tabs = [...document.querySelectorAll('.tab-item')];
    const allowed = admin ? ['workbench', 'dam'] : ['text-search', 'image-search', 'huopan', 'collage', 'wireframe'];
    const panels = ['workbench', 'text-search', 'image-search', 'dam', 'huopan', 'collage', 'wireframe'];
    const title = admin ? '库 / 图片管理' : '选品工作台';
    document.title = title;
    document.querySelector('.brandtext strong').textContent = title;
    document.querySelector('.brandtext small').textContent = admin ? '商品、图片和向量数据维护' : '检索 · 货盘 · 拼图 · 线框';
    if (!admin && !window.p2WorkbenchMounted) {
      const link = document.createElement('a');
      link.className = 'page-switch';
      link.textContent = '管理入口';
      const destination = new URL('/admin/', location.origin);
      if (url.searchParams.has('brand')) destination.searchParams.set('brand', url.searchParams.get('brand'));
      link.href = destination.pathname + destination.search;
      link.id = 'workbench-page-switch';
      document.querySelector('.topright').replaceChildren(link);
    }
    if (admin) {
      document.querySelector('.topbar').remove();
      document.querySelector('[data-tab="workbench"]').textContent = '商品与图片维护';
      const boardsPanel = document.getElementById('tab-huopan').firstElementChild;
      boardsPanel.id = 'admin-huopan-panel';
      document.getElementById('catalog-panel').after(boardsPanel);
      document.getElementById('huopan-title').textContent = '货盘管理';
    }
    function switchTab(name) {
      if (!allowed.includes(name)) return;
      panels.forEach(panel => { document.getElementById('tab-' + panel).hidden = panel !== name; });
      tabs.forEach(tab => tab.classList.toggle('active', tab.dataset.tab === name));
    }
    tabs.forEach(tab => {
      tab.hidden = !allowed.includes(tab.dataset.tab);
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });
    switchTab(admin ? 'workbench' : 'text-search');
  };
})();
