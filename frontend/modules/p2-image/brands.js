// Every page carries its own brand; changing another tab cannot redirect a task.
(() => {
  const page = new URL(location.href);
  const codes = page.searchParams.getAll('brand');
  if (codes.length !== 1 || !/^[a-z][a-z0-9]{1,15}$/i.test(codes[0])) {
    throw new Error('请从工作台打开对应品牌');
  }
  const selected = codes[0].toUpperCase();
  page.searchParams.set('brand', selected);
  history.replaceState(null, '', page);
  window.currentBrandCode = selected;
  const coreMemberPosts = new Set([
    '/api/vector/search', '/api/vector/image-search', '/api/collage/export',
    '/api/collage/download', '/api/wireframe/download',
    '/api/product-list/preview', '/api/product-list/download',
    '/api/huopan/boards/active',
  ]);
  const coreCsrfCookie = '__Host-ops-core-csrf=';
  function coreCsrfValue() {
    const entry = document.cookie.split(';').map(cookie => cookie.trim())
      .find(cookie => cookie.startsWith(coreCsrfCookie));
    if (!entry) return '';
    try {
      const value = decodeURIComponent(entry.slice(coreCsrfCookie.length));
      return /^[!-~]+$/.test(value) ? value : '';
    } catch {
      return '';
    }
  }

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, options = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? input, location.href);
    if (url.origin === location.origin && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/dam/'))) {
      const headers = new Headers(request?.headers);
      new Headers(options.headers).forEach((value, key) => headers.set(key, value));
      headers.set('X-Brand-Code', selected);

      const method = String(options.method ?? request?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && !url.username && !url.password &&
          coreMemberPosts.has(url.pathname) && await window.workbenchCoreMode) {
        const csrf = coreCsrfValue();
        if (csrf) headers.set('X-CSRF-Token', csrf);
        else headers.delete('X-CSRF-Token');
        // Fetch the validated URL rather than resolving a relative path against a page base.
        return originalFetch(request ?? url.href, { ...options, headers, credentials: 'same-origin', redirect: 'error' });
      }
      return originalFetch(input, { ...options, headers });
    }
    return originalFetch(input, options);
  };
  const el = id => document.getElementById(id);
  let token = '', brands = [], editing = false;
  const switchBrand = code => {
    const url = new URL(location.href);
    url.searchParams.set('brand', code);
    location.assign(url);
  };
  const show = async settings => {
    editing = settings;
    const brand = brands.find(b => b.code === selected);
    el('brand-dialog-title').textContent = settings ? '品牌设置' : '添加品牌';
    el('brand-name-input').value = settings ? brand.name : '';
    el('brand-code-input').value = settings ? brand.code : '';
    el('brand-name-input').readOnly = false;
    el('brand-code-input').readOnly = settings;
    el('brand-lifecycle').hidden = true;
    el('brand-inactive-area').hidden = !settings;
    el('brand-dialog-save').disabled = settings;
    el('brand-aliases-input').value = settings ? brand.aliases.join('、').replaceAll('、', '\n') : '';
    el('brand-dialog-status').textContent = settings ? `已绑定图池：${brand.folder_ids.join('、') || '尚未绑定，可在 DAM ID 回填区域添加'}` : '保存后自动创建独立工作区；DAM 图池 ID 可稍后添加。';
    el('brand-dialog').showModal();
    if(settings){
      try{
        const response=await fetch('/api/brands/management',{cache:'no-store'});
        const data=await response.json();if(!response.ok)throw new Error(data.error||'读取品牌设置失败');
        const current=data.brands.find(b=>b.code===selected);
        el('brand-code-input').readOnly=current.has_data||current.protected;
        el('brand-lifecycle').hidden=current.protected;
        el('brand-delete').disabled=current.has_data;
        el('brand-dialog-status').textContent=current.has_data?'名称和别名可修改；已有数据或图池关联，编码保持固定。':'当前品牌为空，名称、编码和别名均可修改。';
        el('brand-inactive-list').replaceChildren();
        const inactive=data.brands.filter(b=>b.disabled||b.deleted);
        for(const item of inactive){
          const row=document.createElement('div');const label=document.createElement('span');
          label.textContent=`${item.name} / ${item.code}（${item.deleted?'已删除':'已停用'}） `;
          const button=document.createElement('button');button.type='button';button.className='button quiet';button.textContent='恢复';
          button.onclick=()=>lifecycle('enable',item.code,button);row.append(label,button);el('brand-inactive-list').append(row);
        }
        if(!inactive.length)el('brand-inactive-list').textContent='暂无已停用或已删除的品牌';
        el('brand-dialog-save').disabled=false;
      }catch(error){el('brand-dialog-status').textContent=error.message;}
    }
  };
  async function lifecycle(action,code,button){
    const wording={delete:'删除此空品牌？它会从品牌列表移除，可在已删除品牌中恢复。',disable:'停用此品牌？现有数据保留，恢复后可继续使用。',enable:'恢复此品牌？'};
    if(!confirm(wording[action]))return;
    button.disabled=true;
    try{
      const response=await fetch('/api/brands/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Workbench-Token':token},body:JSON.stringify({code})});
      const data=await response.json();if(!response.ok)throw new Error(data.error||'品牌操作失败');
      const next = action === 'enable' ? code : brands.find(item => item.code !== code)?.code;
      if (!next) throw new Error('当前品牌已停用，请从工作台打开可用品牌');
      switchBrand(next);
    }catch(error){el('brand-dialog-status').textContent=error.message;button.disabled=false;}
  }
  el('brand-disable').onclick=()=>lifecycle('disable',selected,el('brand-disable'));
  el('brand-delete').onclick=()=>lifecycle('delete',selected,el('brand-delete'));
  el('brand-picker').addEventListener('change', e => switchBrand(e.target.value));
  el('brand-add-button').addEventListener('click', () => show(false));
  el('brand-settings-button').addEventListener('click', () => show(true));
  el('brand-dialog-cancel').addEventListener('click', () => el('brand-dialog').close());
  el('brand-form').addEventListener('submit', async e => {
    e.preventDefault();
    const button = el('brand-dialog-save');
    button.disabled = true;
    try {
      const response = await fetch(editing ? '/api/brands/settings' : '/api/brands/add', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench-Token': token },
        body: JSON.stringify({ original_code:editing?selected:undefined,name: el('brand-name-input').value.trim(), code: el('brand-code-input').value.trim(), aliases: el('brand-aliases-input').value }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '品牌保存失败');
      switchBrand(data.brand.code);
    } catch (error) { el('brand-dialog-status').textContent = error.message; }
    finally { button.disabled = false; }
  });
  fetch('/api/brands', { cache: 'no-store' }).then(async response => {
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取品牌失败');
    token = data.token; brands = data.brands;
    const brand = brands.find(b => b.code === selected);
    if (!brand) throw new Error('当前品牌不存在，请从列表选择已添加的品牌');
    el('brand-picker').replaceChildren(...brands.map(b => {
      const option = document.createElement('option');
      option.value = b.code; option.textContent = `${b.name} / ${b.code}`;
      option.selected = b.code === selected;
      return option;
    }));
    el('brand-scope-status').textContent = `当前品牌：${brand.name} · 导入、更新、上传与检索均在此品牌内进行`;
    el('brand-add-button').disabled = false;
    el('brand-settings-button').disabled = false;
    if (window.p2WorkbenchMounted) return;
    el('dam-template').href = `/api/dam/template?brand=${encodeURIComponent(selected)}`;
    document.querySelectorAll('iframe[data-brand-src]').forEach(frame => {
      const url = new URL(frame.dataset.brandSrc, location.href);
      if (url.origin === location.origin) { url.searchParams.set('brand', selected); frame.src = url.pathname + url.search; }
    });
  }).catch(error => { el('brand-scope-status').textContent = error.message; });
})();
