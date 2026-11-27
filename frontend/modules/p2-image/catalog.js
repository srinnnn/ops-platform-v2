/* Full-workbook version management; shared helpers are provided by app.js. */
let catalogState = null;
let catalogView = '';
let catalogPage = 0;
let catalogBusy = false;
let catalogTimer;
let catalogDetailRequest = 0;
const catalogStates = {preview: '待确认', confirmed: '目录已更新', complete: '已完成',
  needs_attention: '有待处理项', pending: '待处理', running: '执行中', failed: '失败',
  waiting_image: '待补图', waiting_upload: '待上传 DAM', idle: '未执行'};
const catalogKinds = {new: '新增', changed: '信息修改', missing: '本次未出现', reappeared: '重新出现', unchanged: '未变化'};
const catalogFields = {name:'名称', brand:'品牌', brand_code:'品牌码', sku:'货号', spu:'款号', excel_product_id:'产品ID',
  category:'大类', subcategory:'品类', color:'颜色', season:'季节', audience:'人群',
  technology:'科技', year:'年份', series:'系列', theme:'主题', occasion:'场合', style:'风格',
  material:'材质', list_price:'吊牌价', actual_price:'实际售价', image_sources:'主图地址'};

function catalogControls() {
  const running = catalogState?.job?.state === 'running';
  const version = catalogState?.versions?.find(v => v.id === catalogView);
  $('catalog-file').disabled = catalogBusy || running;
  $('catalog-preview').disabled = catalogBusy || running;
  $('catalog-confirm').disabled = catalogBusy || running || version?.state !== 'preview';
  $('catalog-run').disabled = catalogBusy || running || !catalogState?.active_id;
  $('catalog-progress').hidden = !running;
  if (running) {
    $('catalog-progress').max = Math.max(catalogState.job.total || 1, 1);
    $('catalog-progress').value = catalogState.job.done || 0;
  }
}

async function catalogRefresh() {
  clearTimeout(catalogTimer);
  try {
    const response = await fetch('/api/catalog/status', {cache: 'no-store'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '大表状态读取失败');
    const previousJob = catalogState?.job?.state;
    catalogState = data;
    if (!catalogView || !data.versions.some(v => v.id === catalogView)) catalogView = data.active_id || data.versions[0]?.id || '';
    $('catalog-versions').innerHTML = data.versions.map(v =>
      `<option value="${esc(v.id)}">${esc(v.source)} · ${esc(new Date(v.created).toLocaleString('zh-CN'))} · ${esc(catalogStates[v.state] || v.state)}${v.id === data.active_id ? '（当前）' : ''}</option>`).join('');
    $('catalog-versions').value = catalogView;
    $('catalog-empty').hidden = data.versions.length > 0;
    $('catalog-version-area').hidden = data.versions.length === 0;
    const active = data.versions.find(v => v.id === data.active_id);
    $('catalog-current').textContent = active ? `当前目录：${data.products} 个商品 · ${active.source} · ${new Date(active.created).toLocaleString('zh-CN')}` : '尚未建立商品大表基准；首次确认将接入现有图片资产。';
    $('catalog-job-status').textContent = data.job?.message || '';
    $('catalog-task-summary').textContent = data.tasks.map(t => `${catalogStates[t.state] || t.state} ${t.count}`).join(' · ');
    $('catalog-steps').innerHTML = data.steps.map(s => `<li>${esc({prices:'价格同步',metadata:'检索信息更新',assets:'图片资产处理'}[s.name] || s.name)}：${esc(catalogStates[s.state] || s.state)}${s.message ? ` · ${esc(s.message)}` : ''}</li>`).join('');
    $('catalog-pending').innerHTML = data.pending.length ? `<div class="catalog-table-wrap"><table class="catalog-table"><thead><tr><th>品牌</th><th>货号</th><th>状态</th><th>处理说明</th></tr></thead><tbody>${data.pending.map(t => `<tr><td>${esc(t.brand)}</td><td>${esc(t.sku)}</td><td>${esc(catalogStates[t.state] || t.state)}</td><td>${esc(t.message)}</td></tr>`).join('')}</tbody></table></div><p class="hint">显示前 50 个待处理商品。补图后可在命名工作台完成关联与命名，再点击继续处理。</p>` : '';
    catalogControls();
    if (previousJob === 'running' && data.job?.state !== 'running') {
      refreshVectorStatus().catch(() => {});
      refreshPriceStatus().catch(() => {});
      await catalogShowDetail();
    }
    if (data.job?.state === 'running') catalogTimer = setTimeout(catalogRefresh, 2000);
  } catch (error) {
    $('catalog-job-status').textContent = error.message;
    catalogTimer = setTimeout(catalogRefresh, 10000);
  }
}

async function catalogShowDetail() {
  const request = ++catalogDetailRequest;
  if (!catalogView) return;
  const kind = $('catalog-kind').value;
  const response = await fetch(`/api/catalog/detail?version=${encodeURIComponent(catalogView)}&kind=${encodeURIComponent(kind)}&page=${catalogPage}`, {cache:'no-store'});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '差异读取失败');
  if (request !== catalogDetailRequest) return;
  const s = data.version.summary;
  $('catalog-summary').innerHTML = [['total','本次商品'],['new','新增'],['changed','信息修改'],['price_changed','价格变化'],['missing','本次未出现'],['reappeared','重新出现'],['unchanged','未变化']].map(([key,label]) => `<div><strong>${s[key] || 0}</strong><span>${label}</span></div>`).join('');
  $('catalog-detail').innerHTML = data.rows.length ? `<div class="catalog-table-wrap"><table class="catalog-table"><thead><tr><th>变化</th><th>品牌 / 货号</th><th>商品</th><th>字段变化</th></tr></thead><tbody>${data.rows.map(r => {
    const changes = r.kind === 'new' ? '新增商品' : r.kind === 'missing' ? '保留历史资产，标记本次大表未包含' : Object.entries(r.changes).map(([key, value]) => `${catalogFields[key] || key}：${JSON.stringify(value.old)} → ${JSON.stringify(value.new)}`).join('；') || '商品信息未变化';
    return `<tr><td>${esc(catalogKinds[r.kind] || r.kind)}</td><td>${esc(r.brand)}<br>${esc(r.sku)}</td><td>${esc(r.data.name)}</td><td>${esc(changes)}</td></tr>`;
  }).join('')}</tbody></table></div>` : '<p class="hint">此分类没有差异记录。</p>';
  $('catalog-page').textContent = `${catalogPage + 1} / ${Math.max(1, Math.ceil(data.total / 50))} 页 · 共 ${data.total} 条`;
  $('catalog-prev').disabled = catalogPage === 0;
  $('catalog-next').disabled = (catalogPage + 1) * 50 >= data.total;
  catalogControls();
}

async function catalogAction(action) {
  if (catalogBusy) return;
  if (!state.token) return notify('页面还在连接服务，请稍后重试', true);
  catalogBusy = true;
  catalogControls();
  try {
    if (action === 'preview') {
      const file = $('catalog-file').files[0];
      if (!file || !/\.xlsx$/i.test(file.name)) throw new Error('请选择完整最新版商品大表（.xlsx）');
      if (file.size > 50 * 1024 * 1024) throw new Error('商品大表必须在 50 MB 以内');
      $('catalog-job-status').textContent = '正在校验大表并比较变化…';
      const data = await putFile(`/api/catalog/file?name=${encodeURIComponent(file.name)}`, file);
      catalogView = data.version.id;
      catalogPage = 0;
      $('catalog-kind').value = '';
      notify('差异预览已生成，确认前不会修改商品目录');
    } else if (action === 'confirm') {
      await api('/api/catalog/confirm', {version_id: catalogView});
      $('catalog-processing').open = true;
      notify('商品目录已更新，可以继续处理图片、向量和价格');
    } else if (action === 'run') {
      $('catalog-processing').open = true;
      const upload = $('catalog-upload-dam').checked;
      const folder = Number($('catalog-folder').value);
      if (upload && !folder) throw new Error('上传 DAM 前请填写目标图池 ID');
      await api('/api/catalog/run', {version_id: catalogState.active_id, upload, folder_id: folder,
        retry_unknown: $('catalog-retry-unknown').checked, recheck_sources: $('catalog-recheck').checked});
      notify('增量处理已开始，可查看进度和待处理清单');
    }
    await catalogRefresh();
    await catalogShowDetail();
  } catch (error) {
    $('catalog-job-status').textContent = error.message;
    notify(error.message, true);
  } finally {
    catalogBusy = false;
    catalogControls();
  }
}

$('catalog-preview').addEventListener('click', () => catalogAction('preview'));
$('catalog-confirm').addEventListener('click', () => catalogAction('confirm'));
$('catalog-run').addEventListener('click', () => catalogAction('run'));
$('catalog-refresh').addEventListener('click', async () => {
  try { await catalogRefresh(); await catalogShowDetail(); } catch (error) { notify(error.message, true); }
});
$('catalog-versions').addEventListener('change', async () => {
  catalogView = $('catalog-versions').value; catalogPage = 0;
  try { await catalogShowDetail(); } catch (error) { notify(error.message, true); }
});
$('catalog-kind').addEventListener('change', async () => {
  catalogPage = 0;
  try { await catalogShowDetail(); } catch (error) { notify(error.message, true); }
});
for (const [id, delta] of [['catalog-prev', -1], ['catalog-next', 1]]) {
  $(id).addEventListener('click', async () => {
    catalogPage = Math.max(0, catalogPage + delta);
    try { await catalogShowDetail(); } catch (error) { notify(error.message, true); }
  });
}
$('catalog-upload-dam').addEventListener('change', () => {
  $('catalog-folder-label').hidden = !$('catalog-upload-dam').checked;
});
catalogRefresh().then(catalogShowDetail).catch(error => { $('catalog-job-status').textContent = error.message; });
