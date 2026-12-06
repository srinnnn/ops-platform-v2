const $ = (id) => document.getElementById(id);
const state = { token: '', products: [], images: [], filterSku: '', query: '', status: 'all', page: 0, selected: new Set(), preview: null, busy: false, dataDir: '', vectorJob: null, damDatabase: '', damItems: [], visionProviders: [], topK: 10, brandBatch: '', brandPage: 0 };
const PAGE_SIZE = 12;
const TYPES = [['', '待判断'], ['PRODUCT', '产品图'], ['MODEL', '模特图'], ['DETAIL', '细节图'], ['POSTER', '海报图'], ['SIZECHART', '尺码图'], ['PACKAGING', '包装图'], ['SWATCH', '色卡图'], ['CUTOUT', '抠图']];
const VIEWS = [['', '待判断'], ['FRONT', '正面'], ['SIDE', '侧面'], ['BACK', '背面']];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function damResultImage(row) {
  const filename = row.filename || row.image_filename;
  if (!filename) return '<div class="dam-image-unavailable">无图片</div>';
  if (!row.dam_asset_id) return '<div class="dam-image-unavailable">图片尚未关联 DAM ID</div>';
  const source = '/api/vector/image?filename=' + encodeURIComponent(filename) + '&brand=' + encodeURIComponent(window.currentBrandCode || 'ANTA');
  return `<img loading="lazy" src="${esc(window.p2Path?.(source) ?? source)}" alt="${esc(row.name || row.sku || filename)}" onerror="this.hidden=true;this.nextElementSibling.hidden=false"><div class="dam-image-unavailable" hidden>DAM 图片加载失败，请重试</div>`;
}


function notify(message, error = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = `toast${error ? ' error' : ''}`;
  toast.hidden = false;
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => { toast.hidden = true; }, 5200);
}

async function api(path, payload) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Workbench-Token': state.token },
    body: JSON.stringify(payload),
  });
  let data;
  try { data = await response.json(); } catch { throw new Error('服务器响应格式错误'); }
  if (!response.ok) throw new Error(data.error || `请求失败：${response.status}`);
  return data;
}

function payload() {
  return {
    images_dir: $('images-dir').value.trim(),
    product_file: $('product-file').value.trim(),
    images: state.images.map(({ source_path, sku, image_type, view, detail_part, composition, tone, sequence, note }) =>
      ({ source_path, sku, image_type, view, detail_part, composition, tone, sequence, note })),
  };
}

function setBusy(value) {
  state.busy = value;
  for (const id of ['upload-btn', 'preview-btn', 'bulk-apply']) $(id).disabled = value;
  $('copy-btn').disabled = value || !state.preview || state.preview.ready !== state.preview.total;
}

function invalidateBrandReview() {
  state.brandBatch = '';
  $('brand-results-panel').hidden = true;
  $('brand-vision').disabled = true;
  $('brand-copy').disabled = true;
  $('brand-audit-link').hidden = true;
  $('brand-vision-audit-link').hidden = true;
  $('brand-issues').innerHTML = '';
  $('brand-status').textContent = '输入已修改，请重新核对表格与图片。';
}

async function showBrandResults(batch, page = 0) {
  const query = $('brand-results-search').value.trim();
  const response = await fetch(`/api/brand/results?batch=${encodeURIComponent(batch)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}&page=${page}&q=${encodeURIComponent(query)}`, { cache: 'no-store' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '读取关联结果失败');
  state.brandBatch = batch;
  state.brandPage = result.page;
  $('workspace').hidden = true;
  $('output-panel').hidden = true;
  $('brand-results-panel').hidden = false;
  $('brand-results-summary').innerHTML = `<span>产品与图片已匹配 ${result.matched} / ${result.total}</span><span>待关联 0 条</span><span>图片类型已识别 ${result.typed} / ${result.total}</span><span>视角已识别 ${result.viewed} / ${result.total}</span>`;
  $('brand-results-list').innerHTML = result.rows.length ? result.rows.map((row) => {
    const imageUrl = `/api/brand/image?batch=${encodeURIComponent(batch)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}&source=${encodeURIComponent(row.source_path)}`;
    return `
    <div class="preview-row brand-preview-row">
      <a class="brand-result-image" href="${esc(imageUrl)}&amp;full=1" target="_blank" rel="noopener" title="打开原图">
        <img loading="lazy" src="${esc(imageUrl)}" alt="${esc(row.sku)} 原图" onerror="this.hidden=true;this.nextElementSibling.hidden=false">
        <span hidden>原图不可用</span>
      </a>
      <span class="tag">已匹配</span><strong>SKU ${esc(row.sku)}</strong>
      <span title="${esc(row.source_path)}">${esc(row.source_path)}</span><span>${esc(row.name)}</span>
      <span>${esc(row.image_type || '类型待判断')} · ${esc(row.view || '角度待判断')}</span>
    </div>`;
  }).join('') : '<p>没有符合条件的关联记录。</p>';
  const pageCount = Math.max(1, Math.ceil(result.filtered / result.page_size));
  $('brand-results-page').textContent = `第 ${result.page + 1} / ${pageCount} 页 · 符合条件 ${result.filtered} 条`;
  $('brand-results-prev').disabled = result.page <= 0;
  $('brand-results-next').disabled = result.page + 1 >= pageCount;
  $('brand-vision').disabled = result.completed;
  $('brand-copy').disabled = !result.vision_ready || result.completed;
  $('brand-audit-link').href = `/api/brand/audit?batch=${encodeURIComponent(batch)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}`;
  $('brand-audit-link').hidden = false;
  $('brand-vision-audit-link').href = `/api/brand/vision/audit?batch=${encodeURIComponent(batch)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}`;
  $('brand-vision-audit-link').hidden = !result.vision_audit_available;
  if (result.completed && result.output) {
    $('vector-images').value = result.output;
    $('vector-panel').hidden = false;
  }
  return result;
}

async function checkBrandImages() {
  $('brand-check').disabled = true;
  invalidateBrandReview();
  $('brand-status').textContent = '正在按品牌映射核对商品表与图片目录…';
  try {
    const result = await api('/api/brand/check', {
      profile_path: $('brand-profile').value.trim(),
      product_file: $('product-file').value.trim(),
      images_dir: $('images-dir').value.trim(),
      download_map: $('brand-download-map').value.trim(),
    });
    state.brandBatch = result.batch;
    $('brand-audit-link').href = `/api/brand/audit?batch=${encodeURIComponent(result.batch)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}`;
    $('brand-audit-link').hidden = false;
    $('brand-vision').disabled = !result.ready;
    $('brand-status').textContent = `已核对 ${result.total} 条；可处理 ${result.matched} 条，待核对 ${result.issues} 条。${result.ready ? '下一步点“识别图片类型与角度”；不会重新猜货号。' : '请下载报告修正后重新核对；尚未生成命名清单。'}`;
    if (result.ready) await showBrandResults(result.batch);
    $('brand-issues').innerHTML = (result.examples || []).map((row) =>
      `<div class="preview-row"><span>第 ${esc(row.row || '—')} 行 · ${esc(row.sku || '无货号')}</span><span class="bad">${esc(row.detail)}</span></div>`).join('');
    if (result.issues > 10) $('brand-issues').insertAdjacentHTML('beforeend', '<p>这里只显示前 10 条；完整问题请下载核对报告。</p>');
  } catch (error) {
    $('brand-status').textContent = error.message;
    notify(error.message, true);
  } finally { $('brand-check').disabled = false; }
}

async function refreshBrandCopyStatus() {
  try {
    const response = await fetch('/api/brand/status', { cache: 'no-store' });
    const job = await response.json();
    if (!response.ok) throw new Error(job.error || '读取复制状态失败');
    if (state.brandBatch && job.batch && job.batch !== state.brandBatch) return;
    if (job.state === 'running') {
      $('brand-copy').disabled = true;
      $('brand-vision').disabled = true;
      $('brand-status').textContent = `${job.message}；进度 ${job.done || 0}/${job.total || 0}，请勿关闭服务。`;
      clearTimeout(refreshBrandCopyStatus.timer);
      refreshBrandCopyStatus.timer = setTimeout(refreshBrandCopyStatus, 1300);
    } else if (job.state === 'complete') {
      if (job.kind === 'vision') {
        if (state.brandBatch) await showBrandResults(job.batch, state.brandPage);
        $('brand-status').textContent = `${job.message}。请下载图片属性报告检查待确认项；${state.brandBatch ? '核对后可复制命名图片。' : '如需继续，请重新核对商品表与图片。'}`;
        $('brand-vision').disabled = !state.brandBatch;
        $('brand-copy').disabled = !state.brandBatch;
        $('brand-vision-audit-link').href = `/api/brand/vision/audit?batch=${encodeURIComponent(job.batch)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}`;
        $('brand-vision-audit-link').hidden = false;
        return;
      }
      $('brand-status').textContent = `${job.message}。输出目录：${job.output}。现在可以进入图片向量库步骤。`;
      if (state.brandBatch) await showBrandResults(job.batch, state.brandPage);
      $('vector-images').value = job.output;
      $('vector-panel').hidden = false;
      $('dam-panel').hidden = false;
      $('search-panel').hidden = false;
      $('brand-copy').disabled = true;
      $('brand-vision').disabled = true;
    } else if (job.state === 'failed') {
      $('brand-status').textContent = `${job.kind === 'vision' ? '属性识别' : '复制'}失败：${job.message}。原图未修改；${job.kind === 'vision' ? '可重试，已完成的图片会复用缓存。' : '请重新核对后再试。'}`;
      $('brand-copy').disabled = true;
      $('brand-vision').disabled = job.kind !== 'vision' || !state.brandBatch;
      if (job.kind === 'vision' && job.audit) {
        $('brand-vision-audit-link').href = `/api/brand/vision/audit?batch=${encodeURIComponent(job.batch)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}`;
        $('brand-vision-audit-link').hidden = false;
      }
      notify(job.message, true);
    }
  } catch (error) { $('brand-status').textContent = error.message; }
}

async function startBrandVision() {
  if (!state.brandBatch) return notify('请先核对商品表与图片', true);
  const provider = state.visionProviders.find((item) => item.id === $('vision-provider').value);
  if (!provider?.available) return notify('请先配置所选图片分析服务的 API Key，并重启工作台', true);
  $('brand-vision').disabled = true;
  $('brand-copy').disabled = true;
  $('brand-status').textContent = '正在启动图片属性识别；只对不同图片内容调用模型，不重新猜货号…';
  try {
    await api('/api/brand/vision/start', {
      batch: state.brandBatch, provider: $('vision-provider').value, model: $('vision-model').value.trim(),
    });
    await refreshBrandCopyStatus();
  } catch (error) {
    $('brand-status').textContent = error.message;
    $('brand-vision').disabled = false;
    notify(error.message, true);
  }
}

async function copyBrandImages() {
  if (!state.brandBatch) return notify('请先核对商品表与图片', true);
  $('brand-copy').disabled = true;
  $('brand-status').textContent = '正在启动命名副本任务…';
  try {
    await api('/api/brand/copy', { batch: state.brandBatch });
    await refreshBrandCopyStatus();
  } catch (error) {
    $('brand-status').textContent = error.message;
    notify(error.message, true);
    $('brand-copy').disabled = false;
  }
}

async function putFile(path, file) {
  const response = await fetch(path, { method: 'PUT', headers: { 'X-Workbench-Token': state.token }, body: file });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '文件导入失败');
  return data;
}

function invalidatePreview() {
  state.preview = null;
  $('copy-btn').disabled = true;
  $('preview-summary').hidden = true;
  $('preview-list').innerHTML = '';
  $('result-path').textContent = '';
  $('output-status').textContent = '资料已修改，请重新生成预览';
}

function filteredIndices() {
  const q = state.query.toLocaleLowerCase();
  return state.images.map((row, index) => ({ row, index })).filter(({ row }) => {
    if (state.filterSku && row.sku !== state.filterSku) return false;
    if (state.status === 'missing' && row.sku) return false;
    if (state.status === 'assigned' && !row.sku) return false;
    if (state.status === 'review' && (row.sku || row.review_resolved)) return false;
    if (state.status === 'no-product' && row.match_status !== '无对应产品') return false;
    return !q || row.source_path.toLocaleLowerCase().includes(q) || row.sku.includes(q);
  }).map(({ index }) => index);
}

function recognitionCounts() {
  return {
    total: state.images.length,
    matched: state.images.filter((row) => Boolean(row.sku)).length,
    review: state.images.filter((row) => !row.sku && !row.review_resolved).length,
    typed: state.images.filter((row) => Boolean(row.image_type)).length,
    viewed: state.images.filter((row) => Boolean(row.view)).length,
  };
}

function renderProducts() {
  const counts = new Map();
  for (const row of state.images) counts.set(row.sku, (counts.get(row.sku) || 0) + 1);
  $('product-count').textContent = String(state.products.length);
  $('all-count').textContent = String(state.images.length);
  $('all-products').classList.toggle('active', !state.filterSku);
  $('product-list').innerHTML = state.products.map((item) => `
    <button type="button" class="product-item ${state.filterSku === item.sku ? 'active' : ''}" data-sku="${esc(item.sku)}">
      <span><strong>${esc(item.name || item.sku)}</strong><small>${esc(item.sku)} · ${esc(item.color || '颜色未填')}</small></span><b>${counts.get(item.sku) || 0}</b>
    </button>`).join('');
  $('bulk-product').innerHTML = '<option value="">选择产品</option>' + state.products.map((item) =>
    `<option value="${esc(item.sku)}">${esc(item.name || item.sku)} · ${esc(item.sku)}</option>`).join('');
  const { total, matched, review, typed, viewed } = recognitionCounts();
  $('summary').innerHTML = `<span class="${matched < total ? 'warn' : ''}">产品已匹配 ${matched} / ${total}</span><span class="${review ? 'warn' : ''}">待处理匹配 ${review} 张</span><span class="${typed < total ? 'warn' : ''}">图片类型已识别 ${typed} / ${total}</span><span class="${viewed < total ? 'warn' : ''}">视角已识别 ${viewed} / ${total}</span>`;
}

function productOptions(selected) {
  return `<option value="">待关联产品</option>` + state.products.map((item) =>
    `<option value="${esc(item.sku)}" ${selected === item.sku ? 'selected' : ''}>${esc(item.name || item.sku)} · ${esc(item.sku)}</option>`).join('');
}

function typeOptions(selected) {
  return TYPES.map(([value, label]) => `<option value="${esc(value)}" ${selected === value ? 'selected' : ''}>${esc(label)}</option>`).join('');
}

function viewOptions(selected) {
  return VIEWS.map(([value, label]) => `<option value="${esc(value)}" ${selected === value ? 'selected' : ''}>${esc(label)}</option>`).join('');
}

function matchReview(row) {
  if (row.sku || row.review_resolved) return '';
  const candidates = Array.isArray(row.match_candidates) ? row.match_candidates : [];
  const evidence = row.technology_evidence;
  const evidenceText = evidence?.ocr_tokens?.length
    ? `图中文字技术词：${evidence.ocr_tokens.join('、')}；${evidence.status === 'unique' ? '唯一匹配' : evidence.status === 'ambiguous' ? '对应多个 SKU' : 'Excel 中没有对应技术词'}` : '';
  const candidateRows = candidates.length ? candidates.map((item, position) =>
    `<div class="candidate-row"><span>${position + 1}. <strong>${esc(item.name || item.sku)}</strong><small>${esc(item.sku)} · ${esc(item.technology || '无核心技术')}</small></span><em>${Number(item.score).toFixed(3)}</em><button class="button quiet" type="button" data-action="assign-candidate" data-sku="${esc(item.sku)}">确认</button></div>`
  ).join('') : '<span>没有可用候选，请检查 Excel 产品表是否包含对应产品。</span>';
  const gap = row.candidate_gap == null ? '' : `第一名领先 ${Number(row.candidate_gap).toFixed(3)}，低于自动确认阈值 0.050。`;
  return `<div class="match-review"><strong>待处理匹配</strong><span>${esc(gap)}</span>${evidenceText ? `<span>${esc(evidenceText)}</span>` : ''}<div class="candidate-list">${candidateRows}</div><label class="card-field">选择其他 SKU<select data-field="sku">${productOptions(row.sku || '')}</select></label><button class="button quiet" type="button" data-action="assign-selected">确认所选 SKU</button><button class="button quiet" type="button" data-action="no-product">标记为 Excel 无对应产品</button></div>`;
}

function renderImages() {
  const indices = filteredIndices();
  const totalPages = Math.max(1, Math.ceil(indices.length / PAGE_SIZE));
  state.page = Math.min(state.page, totalPages - 1);
  const pageIndices = indices.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
  $('visible-count').textContent = `${indices.length} 张符合条件`;
  $('image-grid').innerHTML = pageIndices.length ? pageIndices.map((index, position) => {
    const row = state.images[index];
    const source = encodeURIComponent(row.source_path);
    const vision = row.vision;
    const suggestedFields = vision ? [
      vision.image_type ? `类型 ${vision.image_type}` : '', vision.view ? `视角 ${vision.view}` : '',
      vision.detail_part ? `部位 ${vision.detail_part}` : '', vision.composition ? `构图 ${vision.composition}` : '',
      vision.tone ? `色调 ${vision.tone}` : '',
    ].filter(Boolean) : [];
    const visionFields = ['image_type', 'view', 'detail_part', 'composition', 'tone'];
    const canAcceptVision = vision && visionFields.some((field) => vision[field] && vision[field] !== row[field]);
    const visionDetails = vision ? `<div class="auto-card-details">
          <strong>视觉分析 · ${esc(vision.provider === 'qwen' ? 'Qwen' : 'DeepSeek')} ${esc(vision.model || '')}</strong>
          ${row.vision_reused ? '<span>本次云端未完成，已复用同一图片此前成功的分析结果。</span>' : ''}
          ${vision.description ? `<span>${esc(vision.description)}</span>` : ''}
          <span>${esc(suggestedFields.join(' · ') || '视觉字段未确定')}</span>
          ${vision.visible_products?.length ? `<span>可见商品：${esc(vision.visible_products.join('、'))}</span>` : ''}
          ${vision.ocr_text ? `<span>图中文字：${esc(vision.ocr_text)}</span>` : ''}
          ${canAcceptVision ? '<button class="button quiet" type="button" data-action="accept-vision">采用类型／视角建议</button>' : ''}
          <label class="card-field">确认图片类型<select data-field="image_type">${typeOptions(row.image_type || '')}</select></label>
          <label class="card-field">确认拍摄视角<select data-field="view">${viewOptions(row.view || '')}</select></label>
          <button class="button quiet" type="button" data-action="save-metadata">保存已确认字段到当前向量库</button>
          ${row.metadata_saved && row.metadata_database === state.damDatabase ? '<span>已保存到当前向量库</span>' : ''}
        </div>` : row.vision_error ? `<div class="auto-card-details"><span>视觉分析未完成：${esc(row.vision_error)}</span></div>` : '';
    return `<article class="image-card" data-index="${index}">
      <div class="image-top"><img loading="lazy" src="/api/image?source=${source}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}" alt="${esc(row.source_path)}"><span class="image-index">${state.page * PAGE_SIZE + position + 1} / ${indices.length}</span></div>
      <div class="card-body"><p class="file-name" title="${esc(row.source_path)}">${esc(row.source_path)}</p>
        <div class="auto-card-details"><strong>${row.sku ? `SKU ${esc(row.sku)}` : 'SKU 未确定'}</strong>
          <span>${esc(row.image_type || '类型未确定')} · ${esc(row.view || '角度未确定')}</span>
          <span>${esc(row.match_method || row.reason || '待自动匹配')}${row.confidence == null ? '' : ` · 相似度 ${Number(row.confidence).toFixed(3)}`}</span></div>
        ${matchReview(row)}
        ${visionDetails}
        <div class="card-footer"><span class="tag ${row.sku ? '' : 'missing'}">${esc(row.match_status || '待匹配')}</span></div>
      </div>
    </article>`;
  }).join('') : '<p class="empty">没有符合条件的图片。</p>';
  $('selected-count').textContent = state.selected.size ? `已选择 ${state.selected.size} 张` : '未选择图片';
  $('page-label').textContent = `第 ${state.page + 1} / ${totalPages} 页`;
  $('prev-page').disabled = state.page === 0;
  $('next-page').disabled = state.page >= totalPages - 1;
}

async function load(runAuto = true) {
  if (state.busy) return;
  setBusy(true);
  $('load-status').textContent = '正在读取图片和产品表…';
  let loaded = false;
  try {
    const data = await api('/api/load', {
      images_dir: $('images-dir').value.trim(),
      product_file: $('product-file').value.trim(),
    });
    state.products = data.products;
    state.images = data.images;
    state.brandBatch = '';
    $('brand-results-panel').hidden = true;
    state.filterSku = '';
    state.query = '';
    state.status = 'all';
    state.page = 0;
    state.selected.clear();
    $('search').value = '';
    $('status-filter').value = 'all';
    $('workspace').hidden = false;
    $('output-panel').hidden = false;
    $('vector-panel').hidden = false;
    $('dam-panel').hidden = false;
    $('search-panel').hidden = false;
    $('load-status').textContent = `已载入 ${data.products.length} 个产品、${data.images.length} 张图片。`;
    renderProducts();
    renderImages();
    invalidatePreview();
    loaded = true;
  } catch (error) {
    $('load-status').textContent = error.message;
    notify(error.message, true);
  } finally { setBusy(false); }
  if (loaded && runAuto) await startAuto();
}

async function restoreCachedAuto() {
  if (!state.images.length) return;
  const response = await fetch('/api/auto/status', { cache: 'no-store' });
  const job = await response.json();
  const sameInputs = job.images_dir === $('images-dir').value.trim()
    && job.product_file === $('product-file').value.trim();
  const sources = new Set(state.images.map((row) => row.source_path));
  if (job.state !== 'complete' || !sameInputs || !Array.isArray(job.rows)
      || job.rows.length !== sources.size || !job.rows.every((row) => sources.has(row.source_path))) {
    $('auto-status').textContent = '尚未运行视觉匹配；需要时点击“自动匹配并生成预览”。';
    return;
  }
  state.images = job.rows;
  $('auto-status').textContent = `${job.message}；已恢复上次结果`;
  renderProducts();
  renderImages();
  await runPreview(false);
}

async function startAuto() {
  if (state.busy) return;
  if (!state.images.length) await load(false);
  if (!state.images.length) return;
  setBusy(true);
  $('auto-btn').disabled = true;
  $('auto-status').textContent = '正在启动批量匹配…';
  try {
    await api('/api/auto/start', {
      images_dir: $('images-dir').value.trim(),
      product_file: $('product-file').value.trim(),
      model_dir: $('auto-model').value.trim(),
      use_vision: $('vision-enable').checked,
      vision_provider: $('vision-provider').value,
      vision_model: $('vision-model').value.trim(),
    });
    await pollAuto();
  } catch (error) {
    $('auto-status').textContent = error.message;
    notify(error.message, true);
    $('auto-btn').disabled = false;
    setBusy(false);
  }
}

async function pollAuto() {
  const response = await fetch('/api/auto/status', {cache: 'no-store'});
  const job = await response.json();
  if (!response.ok) throw new Error(job.error || '读取自动匹配状态失败');
  $('auto-status').textContent = job.state === 'running' ? `正在匹配 ${job.done} / ${job.total}：${job.message}` : job.message;
  if (job.state === 'running') {
    setTimeout(() => pollAuto().catch((error) => {
      $('auto-status').textContent = error.message;
      setBusy(false);
      $('auto-btn').disabled = false;
    }), 900);
    return;
  }
  setBusy(false);
  $('auto-btn').disabled = false;
  if (job.state === 'failed') return notify(job.message, true);
  state.images = job.rows;
  state.page = 0;
  renderProducts();
  renderImages();
  await runPreview(false);
}

async function runPreview(copy = false) {
  if (state.busy) return;
  setBusy(true);
  $('output-status').textContent = copy ? '正在复制命名图片…' : '正在生成命名预览…';
  try {
    const data = await api(copy ? '/api/copy' : '/api/preview', payload());
    state.preview = data;
    const bySource = new Map(data.rows.map((row) => [row.source_path, row]));
    for (const row of state.images) {
      const result = bySource.get(row.source_path);
      if (result) row.sequence = result.sequence;
    }
    renderImages();
    $('preview-summary').hidden = false;
    const { total, matched, typed, viewed } = recognitionCounts();
    $('preview-summary').textContent = `可生成名称 ${data.ready} / ${data.total} 张；产品已匹配 ${matched} / ${total}；图片类型已识别 ${typed} / ${total}；视角已识别 ${viewed} / ${total}。可生成名称不代表图片属性已识别。`;
    $('preview-list').innerHTML = data.rows.slice(0, 100).map((row) => `
      <div class="preview-row"><span title="${esc(row.source_path)}">${esc(row.source_path)}</span><span class="arrow">→</span>
        <span class="${row.filename ? 'new-name' : 'bad'}" title="${esc(row.filename || row.error)}">${esc(row.filename || row.error)}</span>
        <span class="${row.status === '可处理' ? 'tag' : 'tag missing'}">${esc(row.status === '可处理' ? '可生成名称' : row.status)}</span></div>`).join('');
    if (data.rows.length > 100) $('preview-list').insertAdjacentHTML('beforeend', '<p>仅显示前 100 条；完整结果请查看预览 CSV。</p>');
    $('output-status').textContent = copy ? '命名副本已生成' : '预览已生成';
    $('result-path').textContent = copy ? `输出文件夹：${data.output}` : `完整对照表：${data.plan}`;
    if (copy) $('vector-images').value = data.output;
    if (data.ready !== data.total) notify(`还有 ${data.total - data.ready} 张图片需要处理`, true);
    else notify(copy ? '已复制命名图片，原图保持不变' : '命名预览已完成');
  } catch (error) {
    $('output-status').textContent = error.message;
    notify(error.message, true);
  } finally { setBusy(false); }
}

function onCardEdit(event) {
  const field = event.target.dataset.field;
  if (!field) return;
  const card = event.target.closest('.image-card');
  if (!card) return;
  const index = Number(card.dataset.index);
  const row = state.images[index];
  const previousSku = row.sku;
  row[field] = event.target.value.trim();
  if (field === 'sku' && previousSku !== row.sku) row.sequence = '';
  if (field === 'sku' && row.sku) {
    row.match_status = '人工确认';
    row.match_method = '人工选择 SKU';
    row.reason = '';
    row.review_resolved = true;
  }
  if (field === 'image_type' || field === 'view') row.metadata_saved = false;
  invalidatePreview();
  renderProducts();
  renderImages();
}

async function saveConfirmedMetadata(index) {
  const row = state.images[index];
  if (!row?.image_type && !row?.view) return notify('请先核对并选择图片类型或视角', true);
  if (state.busy) return;
  setBusy(true);
  let saved = false;
  $('metadata-status').textContent = `正在核对图片哈希并保存：${row.source_path}`;
  try {
    const result = await api('/api/vector/metadata/confirm', {
      images_dir: $('images-dir').value.trim(),
      entries: [{ source_path: row.source_path, image_type: row.image_type, view: row.view }],
    });
    row.metadata_saved = true;
    row.metadata_database = result.database;
    saved = true;
    $('metadata-status').textContent = `${row.source_path} 已保存到 ${result.database.split(/[\\/]/).pop()}；${result.updated ? '已更新检索元数据' : '元数据原已一致'}`;
    renderProducts();
    renderImages();
    await refreshVectorStatus();
  } catch (error) {
    $('metadata-status').textContent = error.message;
    notify(error.message, true);
  } finally { setBusy(false); }
  if (saved) await runPreview(false);
}

async function uploadFiles() {
  const images = [...$('upload-images').files].filter((file) => /\.(jpg|jpeg|png)$/i.test(file.name));
  const product = $('upload-products').files[0];
  if (!images.length || !product) return notify('请选择图片文件夹和产品 Excel', true);
  if (!/\.xlsx$/i.test(product.name)) return notify('产品表需要 .xlsx 文件', true);
  if (state.busy) return;
  setBusy(true);
  $('upload-btn').disabled = true;
  let imported = false;
  try {
    const batch = await api('/api/upload/start', {});
    await putFile(`/api/upload/file?batch=${encodeURIComponent(batch.batch)}&kind=workbook&path=${encodeURIComponent(product.name)}`, product);
    let done = 0;
    const queue = images.map((file) => {
      const parts = (file.webkitRelativePath || file.name).split('/');
      const relative = parts.length > 1 ? parts.slice(1).join('/') : file.name;
      return { file, relative };
    });
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const item = queue.shift();
        await putFile(`/api/upload/file?batch=${encodeURIComponent(batch.batch)}&kind=image&path=${encodeURIComponent(item.relative)}`, item.file);
        done += 1;
        $('upload-status').textContent = `已导入 ${done} / ${images.length} 张`;
      }
    });
    await Promise.all(workers);
    const finished = await api('/api/upload/finish', { batch: batch.batch });
    $('images-dir').value = finished.images_dir;
    $('product-file').value = finished.product_file;
    $('upload-status').textContent = `导入完成：${finished.images} 张图片、${finished.products} 个产品`;
    imported = true;
    notify('图片和产品表已导入本地工作台');
  } catch (error) {
    $('upload-status').textContent = error.message;
    notify(error.message, true);
  } finally {
    setBusy(false);
    $('upload-btn').disabled = false;
  }
  if (imported) await load();
}

function updateDamSelection() {
  const filename = $('dam-filename').value;
  const item = state.damItems.find((row) => row.filename === filename);
  $('dam-preview').hidden = !item;
  $('dam-preview').src = item ? `/api/vector/image?filename=${encodeURIComponent(filename)}&brand=${encodeURIComponent(window.currentBrandCode || "ANTA")}` : '';
  $('dam-current').textContent = !item ? '选择图片后显示预览' : item.dam_asset_id ? '已关联' : '待关联';
  $('dam-id').value = item?.dam_asset_id || '';
  $('dam-id').disabled = !item || Boolean(item.dam_asset_id);
  $('dam-save').disabled = !item || Boolean(item.dam_asset_id) || !$('dam-id').value.trim();
}

async function refreshDamItems() {
  const response = await fetch('/api/dam/items', { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取向量库图片失败');
  const previous = $('dam-filename').value;
  state.damItems = data.items;
  $('dam-filename').innerHTML = data.items.length
    ? data.items.map((item) => `<option value="${esc(item.filename)}">${esc(item.filename)}${item.dam_asset_id ? ' · 已关联' : ''}</option>`).join('')
    : '<option value="">向量库没有图片</option>';
  if (data.items.some((item) => item.filename === previous)) $('dam-filename').value = previous;
  updateDamSelection();
}

async function saveDamId() {
  const filename = $('dam-filename').value;
  const damId = $('dam-id').value.trim();
  const item = state.damItems.find((row) => row.filename === filename);
  if (!item || item.dam_asset_id || !damId) return notify('请选择未关联的图片并输入 DAM ID', true);
  $('dam-save').disabled = true;
  $('dam-status').textContent = '正在核对并写入 DAM ID…';
  try {
    const data = await api('/api/dam/attach', { entries: [{ technical_filename: filename, dam_asset_id: damId }] });
    await refreshDamItems();
    await refreshVectorStatus();
    $('dam-status').textContent = `已回填 ${filename} → ${damId}；当前 ${data.index.mapped} / ${data.index.count} 张已关联`;
    notify('DAM ID 已写入向量库');
  } catch (error) {
    $('dam-status').textContent = error.message;
    $('dam-save').disabled = false;
    notify(error.message, true);
  }
}

async function refreshVectorStatus() {
  try {
    const response = await fetch('/api/vector/status', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取向量库状态失败');
    state.vectorJob = data.job;
    const job = data.job;
    const index = data.index;
    const hasExistingIndex = Boolean(index.database) && index.count > 0;
    const effectiveState = (job.state === 'idle' && hasExistingIndex) ? 'complete' : job.state;
    const pct = job.total ? Math.round((job.done || 0) / job.total * 100) : (hasExistingIndex ? 100 : 0);
    $('vector-progress').style.width = `${pct}%`;
    const jobText = effectiveState === 'running' ? `向量化中 ${job.done} / ${job.total}：${job.message}`
      : effectiveState === 'failed' ? `向量化失败：${job.message}`
      : effectiveState === 'complete' ? (hasExistingIndex ? `图片向量化完成（${index.count} 张，服务重启后自动恢复）` : '图片向量化完成')
      : '尚未开始新的建库任务';
    $('vector-status').textContent = jobText;
    if (hasExistingIndex) {
      $('vector-panel').hidden = false;
      $('dam-panel').hidden = false;
      $('price-panel').hidden = false;
      $('search-panel').hidden = false;
    }
    const databaseSelect = $('vector-database');
    databaseSelect.innerHTML = (data.databases || []).length
      ? data.databases.map((item) => `<option value="${esc(item.name)}">${esc(item.name)} · DAM ID ${item.mapped}/${item.count}</option>`).join('')
      : '<option value="">尚无向量库</option>';
    databaseSelect.value = index.database ? index.database.split(/[\\/]/).pop() : '';
    $('index-summary').innerHTML = index.database ? `<span>${index.count} 张图片已入库</span><span>${index.mapped} 张已关联 DAM ID</span><span>${index.ready ? 'DAM ID 已齐全' : 'DAM ID 待补齐'}</span>` : '<span>尚无向量库</span>';
    if (window.workbenchRole !== 'member' && index.database && index.database !== state.damDatabase) {
      await refreshDamItems();
      state.damDatabase = index.database;
      renderImages();
    }
    $('vector-build').disabled = effectiveState === 'running';
    if (job.state === 'running') {
      clearTimeout(refreshVectorStatus.timer);
      refreshVectorStatus.timer = setTimeout(refreshVectorStatus, 1300);
    }
  } catch (error) { $('vector-status').textContent = error.message; }
}

async function buildVectorIndex() {
  const imagesDir = $('vector-images').value.trim();
  const modelDir = $('vector-model').value.trim();
  if (!imagesDir || !modelDir) return notify('请填写已命名图片目录和本地模型目录', true);
  $('vector-build').disabled = true;
  $('vector-status').textContent = '正在校验图片和元数据…';
  try {
    const data = await api('/api/vector/build', {
      images_dir: imagesDir,
      metadata_file: `${imagesDir}\\naming_preview.csv`,
      model_dir: modelDir,
    });
    $('vector-status').textContent = `已开始处理 ${data.total} 张图片`;
    await refreshVectorStatus();
  } catch (error) {
    $('vector-status').textContent = error.message;
    notify(error.message, true);
    $('vector-build').disabled = false;
  }
}

async function importDamIds() {
  const file = $('dam-file').files[0];
  if (!file) return notify('请先选择 DAM ID 对照表', true);
  $('dam-import').disabled = true;
  $('dam-status').textContent = '正在核对文件名和 DAM ID…';
  try {
    const data = await putFile(`/api/dam/file?name=${encodeURIComponent(file.name)}`, file);
    const index = data.index;
    $('dam-status').textContent = `已关联 ${index.mapped} / ${index.count} 张；${index.ready ? '全部完成' : '可继续导入剩余 ID'}`;
    await refreshVectorStatus();
    await refreshDamItems();
    notify('DAM ID 已写入向量库');
  } catch (error) {
    $('dam-status').textContent = error.message;
    notify(error.message, true);
  } finally { $('dam-import').disabled = false; }
}

function renderDamFolders(data) {
  if (!$('dam-folder').value.trim() && data.folder_ids.length) {
    $('dam-folder').value = data.folder_ids[0];
  }
  $('dam-folders-status').textContent = data.folder_ids.length
    ? `已允许的图池 ID：${data.folder_ids.join('、')}` : '尚未添加允许上传的图池 ID';
}

async function refreshDamFolders() {
  try {
    const response = await fetch('/api/dam/folders', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取图池 ID 失败');
    renderDamFolders(data);
  } catch (error) { $('dam-folders-status').textContent = error.message; }
}

async function addDamFolder() {
  const raw = $('dam-folder').value.trim();
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    return notify('请填写有效的正整数图池 ID', true);
  }
  $('dam-folder-add').disabled = true;
  try {
    const data = await api('/api/dam/folders/add', { folder_id: raw });
    renderDamFolders(data);
    notify(data.added ? `图池 ${data.folder_id} 已添加，可以上传并自动回填 ID` : `图池 ${data.folder_id} 已在允许列表中`);
  } catch (error) {
    notify(error.message, true);
  } finally { $('dam-folder-add').disabled = false; }
}

async function pushToDam() {
  const folderId = Number($('dam-folder').value);
  if (!folderId) return notify('请填写 DAM 图池 folderId', true);
  if (!confirm('将把向量库中所有未关联 ID 的图片上传到 DAM，确认继续？')) return;
  $('dam-push').disabled = true;
  $('dam-status').textContent = '正在批量上传到 DAM，请耐心等待…';
  try {
    const data = await api('/api/dam/push', { folder_id: folderId });
    let msg = `上传完成：成功 ${data.uploaded} / ${data.total}`;
    if (data.failed && data.failed.length) msg += `；失败 ${data.failed.length} 张，例如：${data.failed[0]}`;
    $('dam-status').textContent = msg;
    await refreshDamItems();
    await refreshVectorStatus();
    notify(msg);
  } catch (error) {
    $('dam-status').textContent = error.message;
    notify(error.message, true);
  } finally { $('dam-push').disabled = false; }
}

async function refreshPriceStatus() {
  const response = await fetch('/api/price/status', { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取价格状态失败');
  $('price-status').textContent = data.priced
    ? `已记录 ${data.priced} 个 SKU 的实际售价、${data.changes} 条价格历史；最近导入 ${data.latest_import.replace('T', ' ')}`
    : '尚未同步价格';
}

function priceImportDone(data) {
  $('price-status').textContent = `本次读取 ${data.import.rows} 个 SKU，实际变价 ${data.import.changed} 个，未变 ${data.import.unchanged} 个；写入时间 ${data.import.imported_at.replace('T', ' ')}`;
  notify('实际售价已同步');
}

async function syncCurrentPrices() {
  const path = $('product-file').value.trim();
  if (!path) return notify('请先选择商品表', true);
  $('price-sync-current').disabled = true;
  $('price-status').textContent = '正在导入当前商品表的价格…';
  try {
    priceImportDone(await api('/api/price/import', {
      path, activity_name: $('price-activity').value.trim(),
    }));
  } catch (error) {
    $('price-status').textContent = error.message;
    notify(error.message, true);
  } finally { $('price-sync-current').disabled = false; }
}

async function syncPriceFile() {
  const file = $('price-file').files[0];
  if (!file) return notify('请先选择独立价格表', true);
  $('price-sync-file').disabled = true;
  $('price-status').textContent = '正在导入价格表…';
  try {
    priceImportDone(await putFile(`/api/price/file?name=${encodeURIComponent(file.name)}&activity=${encodeURIComponent($('price-activity').value.trim())}`, file));
  } catch (error) {
    $('price-status').textContent = error.message;
    notify(error.message, true);
  } finally { $('price-sync-file').disabled = false; }
}

function renderPriceAnswer(answer) {
  const rows = answer.results || [];
  const filterLabel = answer.kind === 'actual_price_filter'
    ? `最新实际售价 ${answer.operator} ¥${answer.amount}` : '';
  $('search-status').textContent = answer.kind === 'not_ready' ? '请先同步商品表中的实际售价' :
    !rows.length ? `${filterLabel || '价格库中'}没有找到符合条件的商品` :
    filterLabel ? `${filterLabel}：找到 ${answer.total} 个 SKU${answer.total > rows.length ? `，显示前 ${rows.length} 个` : ''}` :
    answer.kind === 'gap_ranking' ? `按吊牌价减最新实际售价排序，共显示 ${rows.length} 个 SKU` :
      answer.kind === 'price_history' ? `找到 ${rows.length} 条实际售价记录` :
        `找到 ${rows.length} 个 SKU 的最新实际售价`;
  $('search-results').innerHTML = rows.map((row, index) => `<article class="search-result" ${window.collageAttributes ? window.collageAttributes(row) : ''}>
    ${damResultImage(row)}
    <div class="search-result-body">
      <strong>${answer.kind === 'gap_ranking' ? `${index + 1}. ` : ''}${esc(row.name || row.sku)}</strong>
      <span>品牌 ${esc(row.brand)} · SKU ${esc(row.sku)}${row.color ? ` · ${esc(row.color)}` : ''}</span>
      <span>吊牌价 ¥${esc(row.list_price ?? '-')} · 实际售价 ¥${esc(row.actual_price)}</span>
      ${row.price_gap !== undefined ? `<span>相差 ¥${esc(row.price_gap)}</span>` : ''}
      <span>价格写入时间：${esc((row.recorded_at || '').replace('T', ' '))}${row.activity_name ? ` · 活动 ${esc(row.activity_name)}` : ''}</span>
      ${row.image_filename ? `<span>当前向量库图片：${esc(row.image_filename)}</span>` : ''}
    </div>
  </article>`).join('');
}

async function runVectorSearch() {
  const query = $('vector-query').value.trim();
  if (!query) return notify('请输入要查找的图片描述', true);
  $('vector-search').disabled = true;
  $('search-status').textContent = '正在计算相似度…';
  $('search-results').innerHTML = '';
  try {
    const data = await api('/api/vector/search', { query, top_k: state.topK, include_history: $('search-include-history').checked });
    if (data.mode === 'price') {
      renderPriceAnswer(data.price_answer);
      return;
    }
    const conditions = (data.recognized_conditions || []).map((item) => {
      const mapped = item.match_type === 'semantic'
        ? ` → ${item.display_value || (item.values || []).join('/')}` : '';
      const confidence = item.match_type === 'semantic'
        ? `，置信度 ${Number(item.confidence).toFixed(3)}` : '';
      return `${item.label}：${item.term}${mapped}（${item.source}${confidence}）`;
    }).join(' · ');
    const damStatus = data.dam_image_status === 'unlinked' && (data.results || []).length
      ? '命中结果没有已关联的 DAM ID' : data.dam_image_status === 'partial' ? '部分图片尚未关联 DAM ID' : '';
    const details = [conditions ? `已识别 ${conditions}` : '',
      data.visual_query ? `视觉描述：${data.visual_query}` : '',
      damStatus,
      data.message || ''].filter(Boolean);
    $('search-status').textContent = details.join('；');
    $('search-results').innerHTML = data.results.map((row) => {
      const image = damResultImage(row);
      return `<article class="search-result" ${window.collageAttributes ? window.collageAttributes(row) : ''}>
      ${image}
      <div class="search-result-body"><strong>${esc(row.filename)}</strong>
        <span>相似度 ${Number(row.score).toFixed(3)} · ${esc(row.metadata.semantic_name || row.metadata.subcategory || '')} · 吊牌价 ¥${row.metadata.list_price ? esc(row.metadata.list_price) : '-'}</span>
        <span>${row.current_price ? `最新实际售价 ¥${esc(row.current_price.actual_price)} · 写入 ${esc(row.current_price.recorded_at.replace('T', ' '))}` : '实际售价尚未同步'}</span>
        <span>DAM ID：${esc(row.dam_asset_id || '待关联')}</span>
        <span>字段来源：商品资料 Excel · 视觉属性 云端图片分析 · SKU CLIP匹配</span></div>
    </article>`;
    }).join('');
  } catch (error) {
    $('search-status').textContent = error.message;
    notify(error.message, true);
  } finally { $('vector-search').disabled = false; }
}

function refreshVisionChoice(resetModel = false) {
  const provider = state.visionProviders.find((item) => item.id === $('vision-provider').value);
  if (!provider) return;
  if (resetModel || !$('vision-model').value.trim()) $('vision-model').value = provider.default_model;
  $('vision-enable').disabled = !provider.available;
  if (!provider.available) $('vision-enable').checked = false;
  $('vision-config-status').textContent = provider.available
    ? `已检测到 ${provider.label} 的服务端 API Key；未勾选时不调用云端。`
    : `未检测到 ${provider.label} 的服务端 API Key；设置后重启服务即可启用。`;
}

async function init() {
  try {
    const response = await fetch('/api/config');
    const config = await response.json();
    state.token = config.token;
    state.dataDir = config.data_dir;
    if (config.brand_profile) $('brand-profile').value = config.brand_profile;
    $('images-dir').value = config.images_dir;
    $('product-file').value = config.product_file;
    $('vector-images').value = config.named_images_dir;
    if (config.named_images_dir) $('vector-panel').hidden = false;
    $('vector-model').value = config.model_dir;
    $('auto-model').value = config.model_dir;
    state.visionProviders = config.vision_providers || [];
    const accountResponse = await fetch('/auth/me', {cache:'no-store'});
    if (accountResponse.ok) {
      const account = await accountResponse.json();
      window.workbenchRole = account.enabled && !account.shared_management ? account.role : 'admin';
    }
    if (window.workbenchRole === 'member') {
      await refreshVectorStatus();
      await refreshPriceStatus();
      return;
    }
    const selected = config.vision_selection || {};
    $('vision-provider').value = state.visionProviders.some((item) => item.id === selected.provider)
      ? selected.provider : 'deepseek';
    $('vision-model').value = selected.model || '';
    refreshVisionChoice();
    const latestResponse = await fetch('/api/brand/latest', { cache: 'no-store' });
    const latest = await latestResponse.json();
    if (latestResponse.ok && latest.batch) {
      const result = await showBrandResults(latest.batch);
      $('images-dir').value = result.config.images;
      $('product-file').value = result.config.products;
      $('brand-profile').value = result.config.profile;
      $('brand-download-map').value = result.config.download_map || '';
      $('brand-status').textContent = result.completed
        ? `已恢复精确关联结果；命名副本在 ${result.output}。`
        : result.vision_ready ? '已恢复精确关联及图片属性结果；无需重新识别。' : '已恢复精确关联结果；图片属性尚未全部完成。';
    } else if (config.has_input !== false) {
      await load(false);
      await restoreCachedAuto();
    } else {
      $('brand-status').textContent = '当前品牌尚未导入图片和商品表，请先导入文件。';
    }
    await refreshBrandCopyStatus();
    await refreshVectorStatus();
    await refreshPriceStatus();
  } catch (error) { notify(`无法连接本地服务：${error.message}`, true); }
}

$('brand-check').addEventListener('click', checkBrandImages);
$('brand-vision').addEventListener('click', startBrandVision);
$('brand-copy').addEventListener('click', copyBrandImages);
$('brand-results-search').addEventListener('input', () => {
  clearTimeout(showBrandResults.timer);
  showBrandResults.timer = setTimeout(() => {
    if (state.brandBatch) showBrandResults(state.brandBatch).catch((error) => notify(error.message, true));
  }, 180);
});
$('brand-results-prev').addEventListener('click', () => showBrandResults(state.brandBatch, state.brandPage - 1).catch((error) => notify(error.message, true)));
$('brand-results-next').addEventListener('click', () => showBrandResults(state.brandBatch, state.brandPage + 1).catch((error) => notify(error.message, true)));
for (const id of ['brand-profile', 'brand-download-map']) {
  $(id).addEventListener('input', invalidateBrandReview);
}
$('auto-btn').addEventListener('click', startAuto);
$('vision-provider').addEventListener('change', () => refreshVisionChoice(true));
$('upload-btn').addEventListener('click', uploadFiles);
$('preview-btn').addEventListener('click', () => runPreview(false));
$('copy-btn').addEventListener('click', () => runPreview(true));
$('vector-build').addEventListener('click', buildVectorIndex);
$('vector-database').addEventListener('change', async () => {
  try {
    await api('/api/vector/select', { database: $('vector-database').value });
    state.damDatabase = '';
    await refreshVectorStatus();
    notify('已切换当前向量库');
  } catch (error) { notify(error.message, true); await refreshVectorStatus(); }
});
$('dam-import').addEventListener('click', importDamIds);
$('dam-push').addEventListener('click', pushToDam);
$('dam-folder-add').addEventListener('click', addDamFolder);
refreshDamFolders();
$('dam-filename').addEventListener('change', updateDamSelection);
$('dam-id').addEventListener('input', () => {
  const item = state.damItems.find((row) => row.filename === $('dam-filename').value);
  $('dam-save').disabled = !item || Boolean(item.dam_asset_id) || !$('dam-id').value.trim();
});
$('dam-id').addEventListener('keydown', (event) => { if (event.key === 'Enter') saveDamId(); });
$('dam-save').addEventListener('click', saveDamId);
$('vector-search').addEventListener('click', runVectorSearch);
$('vector-query').addEventListener('keydown', (event) => { if (event.key === 'Enter') runVectorSearch(); });
document.querySelectorAll('.topk-button').forEach((button) => button.addEventListener('click', () => {
  document.querySelectorAll('.topk-button').forEach((item) => item.classList.toggle('active', item === button));
  state.topK = Number(button.dataset.topk);
  if ($('vector-query').value.trim() && !$('vector-search').disabled) runVectorSearch();
}));

let imageSearchFile = null;
let imageSearchId = '';
$('image-search-file').addEventListener('change', (event) => {
  const file = event.target.files[0];
  imageSearchFile = null;
  imageSearchId = '';
  $('image-search-btn').disabled = true;
  $('image-search-preview-wrap').hidden = true;
  $('image-search-status').textContent = '';
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) {
    event.target.value = '';
    $('image-search-status').textContent = '图片超过 10 MiB，请选择较小的参考图。';
    return;
  }
  imageSearchFile = file;
  $('image-search-btn').disabled = false;
  const reader = new FileReader();
  reader.onload = (e) => {
    if (imageSearchFile !== file) return;
    $('image-search-preview').src = e.target.result;
    $('image-search-preview-wrap').hidden = false;
  };
  reader.readAsDataURL(file);
});

$('image-search-btn').addEventListener('click', async () => {
  const selected = imageSearchFile;
  if (!selected) return;
  $('image-search-btn').disabled = true;
  $('image-search-status').textContent = '正在计算图片相似度…';
  $('image-search-results').innerHTML = '';
  try {
    imageSearchId ||= crypto.randomUUID().replaceAll('-', '');
    const form = new FormData();
    form.append('image', selected);
    form.append('image_id', imageSearchId);
    form.append('top_k', '10');
    form.append('include_history', String($('image-include-history').checked));
    const response = await fetch('/api/vector/image-search', {
      method: 'POST',
      headers: { 'X-Workbench-Token': state.token },
      body: form,
    });
    if (response.status === 413) throw new Error('服务器未接收这张图片，请缩小文件后重试。');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '请求失败');
    if (imageSearchFile !== selected) return;
    imageSearchId = '';
    $('image-search-status').textContent = `找到 ${data.count} 张相似图片`;
    $('image-search-results').innerHTML = data.results.map((row) => {
      const meta = row.metadata || {};
      const image = damResultImage(row);
      return `<article class="search-result" ${window.collageAttributes ? window.collageAttributes(row) : ''}>
      ${image}
      <div class="search-result-body"><strong>${esc(row.filename)}</strong>
        <span>${esc(meta.semantic_name || (row.current_price && row.current_price.name) || meta.product_name || '')}</span>
        <span>相似度 ${Number(row.score).toFixed(4)} · 品名 ${esc(meta.product_name || '-')} · 货号 ${esc(meta.product_id || '-')} · 款号 ${esc(meta.product_model || '-')}</span>
        <span>${meta.list_price ? `吊牌价 ¥${esc(meta.list_price)}` : ''}${row.current_price ? ` · 最新实际售价 ¥${esc(row.current_price.actual_price)} · 写入 ${esc(row.current_price.recorded_at.replace('T', ' '))}` : ' · 实际售价尚未同步'}</span>
        <span>DAM ID：${esc(row.dam_asset_id || '待关联')}</span></div>
    </article>`;
    }).join('');
  } catch (error) {
    if (imageSearchFile === selected) {
      $('image-search-status').textContent = error.message;
      notify(error.message, true);
    }
  } finally {
    if (imageSearchFile === selected) $('image-search-btn').disabled = false;
  }
});
$('price-sync-current').addEventListener('click', syncCurrentPrices);
$('price-sync-file').addEventListener('click', syncPriceFile);
$('all-products').addEventListener('click', () => { state.filterSku = ''; state.page = 0; renderProducts(); renderImages(); });
$('product-list').addEventListener('click', (event) => { const button = event.target.closest('[data-sku]'); if (!button) return; state.filterSku = button.dataset.sku; state.page = 0; renderProducts(); renderImages(); });
$('search').addEventListener('input', (event) => { state.query = event.target.value.trim(); state.page = 0; renderImages(); });
$('status-filter').addEventListener('change', (event) => { state.status = event.target.value; state.page = 0; renderImages(); });
$('prev-page').addEventListener('click', () => { state.page -= 1; renderImages(); });
$('next-page').addEventListener('click', () => { state.page += 1; renderImages(); });
$('image-grid').addEventListener('change', (event) => {
  if (event.target.dataset.action === 'select') {
    const index = Number(event.target.closest('.image-card').dataset.index);
    if (event.target.checked) state.selected.add(index); else state.selected.delete(index);
    renderImages();
  } else onCardEdit(event);
});
$('image-grid').addEventListener('input', (event) => { if (event.target.dataset.field === 'sequence') onCardEdit(event); });
$('image-grid').addEventListener('click', async (event) => {
  const action = event.target.dataset.action;
  if (['assign-candidate', 'assign-selected', 'no-product'].includes(action)) {
    const card = event.target.closest('.image-card');
    if (!card || state.busy) return;
    const row = state.images[Number(card.dataset.index)];
    try {
      state.busy = true;
      const result = await api('/api/auto/confirm', {
        source_path: row.source_path,
        sku: action === 'assign-candidate' ? event.target.dataset.sku : action === 'assign-selected' ? row.sku : '',
        no_product: action === 'no-product',
      });
      Object.assign(row, result.row);
      invalidatePreview();
      renderProducts();
      renderImages();
    } catch (error) {
      setStatus(`保存人工确认失败：${error.message}`, true);
    } finally {
      state.busy = false;
    }
    return;
  }
  if (!['accept-vision', 'save-metadata'].includes(action)) return;
  const card = event.target.closest('.image-card');
  if (!card || state.busy) return;
  const index = Number(card.dataset.index);
  const row = state.images[index];
  const vision = row.vision;
  if (event.target.dataset.action === 'accept-vision') {
    if (!vision) return;
    for (const field of ['image_type', 'view', 'detail_part', 'composition', 'tone']) {
      if (vision[field]) row[field] = vision[field];
    }
    invalidatePreview();
    renderProducts();
    renderImages();
  }
  await saveConfirmedMetadata(index);
});
$('bulk-apply').addEventListener('click', () => {
  if (!state.selected.size) return notify('请先选择图片', true);
  const sku = $('bulk-product').value;
  const type = $('bulk-type').value;
  if (!sku && !type) return notify('请选择要应用的产品或类型', true);
  for (const index of state.selected) {
    if (sku && state.images[index].sku !== sku) { state.images[index].sku = sku; state.images[index].sequence = ''; }
    if (type) state.images[index].image_type = type;
  }
  state.selected.clear();
  invalidatePreview(); renderProducts(); renderImages();
  notify('已应用到选中图片');
});

init();

let huopanData = null;
let huopanCurrent = null;
let huopanBoardsCache = [];
let huopanActiveId = null;
let huopanInspectSheets = [];

async function loadHuopanBoards() {
  const response = await fetch('/api/huopan/boards');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取货盘列表失败');
  huopanBoardsCache = data.boards || [];
  huopanActiveId = data.active_id;
  const sel = $('huopan-board-select');
  sel.innerHTML = huopanBoardsCache.map((b) =>
    `<option value="${esc(b.id)}" ${b.id === huopanActiveId ? 'selected' : ''}>${esc(b.name)}${b.exists ? '' : '（文件缺失）'}</option>`).join('');
  $('huopan-config-btn').disabled = !huopanBoardsCache.some(b => b.id === huopanActiveId && b.exists);
  return data;
}

async function loadHuopanThemes() {
  $('huopan-load-status').textContent = '正在读取货盘…';
  $('huopan-theme-grid').innerHTML = '';
  const response = await fetch('/api/huopan/themes');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取失败');
  huopanData = data;
  $('huopan-title').textContent = data.board_name || '货盘检索';
  $('huopan-theme-grid').innerHTML = data.themes.map((t) => `
    <button class="huopan-theme-card" data-huopan-theme="${esc(t.key)}" type="button" ${t.error ? 'disabled' : ''}>
      <strong>${esc(t.label)}</strong>
      <span>${t.count} 个货号 / 款号 · 读取 ${esc(t.kuan_col || '未配置')} 列</span>
      <small>${t.error ? `配置需修正：${esc(t.error)}` : `表头第 ${esc(t.header_row || 1)} 行，仅读取指定列`}</small>
    </button>`).join('');
  $('huopan-load-status').textContent = data.state === 'not_configured' ? data.message : '';
}

async function refreshHuopan() {
  try {
    await loadHuopanBoards();
    await loadHuopanThemes();
  } catch (error) {
    $('huopan-load-status').textContent = error.message;
  }
}

function openHuopanTheme(key) {
  const theme = (huopanData.themes || []).find((t) => t.key === key);
  if (!theme) return;
  huopanCurrent = theme;
  $('huopan-detail-title').textContent = `${theme.label}（${theme.count} 个货号 / 款号 · ${theme.kuan_col} 列）`;
  $('huopan-model-list').innerHTML = theme.models.map((m) =>
    `<button class="huopan-model-chip" data-huopan-model="${esc(m)}" type="button">${esc(m)}</button>`).join('');
  $('huopan-query').value = '';
  $('huopan-results').innerHTML = '';
  $('huopan-status').textContent = '';
  $('huopan-overview').hidden = true;
  $('huopan-detail').hidden = false;
}

function huopanBack() {
  $('huopan-detail').hidden = true;
  $('huopan-overview').hidden = false;
}

function huopanResultCards(data) {
  return (data.results || []).map((row) => {
    const meta = row.metadata || {};
    const image = damResultImage(row);
    return `<article class="search-result" ${window.collageAttributes ? window.collageAttributes(row) : ''}>
      ${image}
      <div class="search-result-body"><strong>${esc(row.filename)}</strong>
        <span>${esc(meta.semantic_name || (row.current_price && row.current_price.name) || meta.product_name || '')}</span>
        <span>相似度 ${Number(row.score).toFixed(4)} · 品名 ${esc(meta.product_name || '-')} · 货号 ${esc(meta.product_id || '-')} · 款号 ${esc(meta.product_model || '-')}</span>
        <span>${meta.list_price ? `吊牌价 ¥${esc(meta.list_price)}` : ''}${row.current_price ? ` · 最新实际售价 ¥${esc(row.current_price.actual_price)} · 写入 ${esc(row.current_price.recorded_at.replace('T', ' '))}` : ' · 实际售价尚未同步'}</span>
        <span>DAM ID：${esc(row.dam_asset_id || '待关联')}</span></div>
    </article>`;
  }).join('');
}

async function huopanSearch(model) {
  const query = (model || $('huopan-query').value).trim();
  if (!query) { notify('请输入款号', true); return; }
  $('huopan-status').textContent = `正在检索款号 ${query}…`;
  $('huopan-results').innerHTML = '';
  try {
    const data = await api('/api/vector/search', { query, top_k: 50, exact_product: true });
    $('huopan-status').textContent = data.message || `款号 ${query}：${(data.results || []).length} 张`;
    $('huopan-results').innerHTML = (data.results || []).length
      ? huopanResultCards(data)
      : '<div class="dam-image-unavailable">无图片</div>';
  } catch (error) {
    $('huopan-status').textContent = error.message;
    notify(error.message, true);
  }
}

async function switchHuopanBoard(boardId) {
  if (!boardId || boardId === huopanActiveId) return;
  try {
    await api('/api/huopan/boards/active', { board_id: boardId });
    huopanActiveId = boardId;
    await loadHuopanThemes();
    huopanBack();
  } catch (error) {
    notify(error.message, true);
  }
}

async function deleteCurrentBoard() {
  const board = huopanBoardsCache.find((b) => b.id === huopanActiveId);
  if (!board) return;
  if (!confirm(`确定删除货盘「${board.name}」吗？此操作不可恢复。`)) return;
  try {
    await api('/api/huopan/boards/delete', { board_id: board.id });
    await refreshHuopan();
    huopanBack();
  } catch (error) {
    notify(error.message, true);
  }
}

let huopanFolderFiles = [];
let huopanImportFile = '';
let huopanImportName = '';
let huopanImportVersion = 0;
let huopanEditingBoard = null;

function resetHuopanPreview() {
  huopanImportFile = '';
  huopanImportName = '';
  huopanInspectSheets = [];
  $('huopan-selected-name').textContent = '';
  $('huopan-sheet-config').innerHTML = '';
  $('huopan-import-save').disabled = true;
}

function openImportModal() {
  huopanEditingBoard = null;
  $('huopan-modal-title').textContent = '导入新货盘';
  $('huopan-file-select').hidden = false;
  $('huopan-import-save').textContent = '保存货盘';
  huopanImportVersion++;
  huopanFolderFiles = [];
  $('huopan-folder').value = '';
  $('huopan-workbook').innerHTML = '';
  $('huopan-workbook-label').hidden = true;
  $('huopan-inspect-status').textContent = '';
  resetHuopanPreview();
  $('huopan-import-modal').hidden = false;
}

function closeImportModal() {
  huopanImportVersion++;
  $('huopan-import-modal').hidden = true;
}

async function selectHuopanFolder() {
  huopanImportVersion++;
  resetHuopanPreview();
  huopanFolderFiles = Array.from($('huopan-folder').files || [])
    .filter((file) => /\.(xlsx|xlsm)$/i.test(file.name) && !file.name.startsWith('~$'))
    .sort((a, b) => a.webkitRelativePath.localeCompare(b.webkitRelativePath, 'zh-CN'));
  $('huopan-workbook').innerHTML = huopanFolderFiles.map((file, i) =>
    `<option value="${i}">${esc(file.webkitRelativePath || file.name)}</option>`).join('');
  $('huopan-workbook').value = huopanFolderFiles.length ? '0' : '';
  $('huopan-workbook-label').hidden = huopanFolderFiles.length < 2;
  if (!huopanFolderFiles.length) {
    $('huopan-inspect-status').textContent = '所选文件夹中没有可导入的 Excel（.xlsx 或 .xlsm）。';
    return;
  }
  await inspectWorkbook();
}

async function inspectWorkbook() {
  const version = ++huopanImportVersion;
  resetHuopanPreview();
  const file = huopanFolderFiles[Number($('huopan-workbook').value)];
  if (!file) return;
  $('huopan-inspect-status').textContent = '正在导入 Excel 并读取 sheet…';
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error('货盘 Excel 必须在 50 MB 以内');
    const data = await putFile(`/api/huopan/file?name=${encodeURIComponent(file.name)}`, file);
    if (version !== huopanImportVersion) return;
    huopanImportFile = data.file;
    huopanImportName = data.name;
    huopanInspectSheets = data.sheets || [];
    $('huopan-selected-name').textContent = `货盘名称：${huopanImportName}`;
    $('huopan-inspect-status').textContent = `找到 ${huopanInspectSheets.length} 个 sheet`;
    renderSheetConfig();
    $('huopan-import-save').disabled = huopanInspectSheets.length === 0;
  } catch (error) {
    if (version !== huopanImportVersion) return;
    $('huopan-inspect-status').textContent = error.message;
    notify(error.message, true);
  }
}

async function openHuopanConfig() {
  const board = huopanBoardsCache.find(b => b.id === huopanActiveId);
  if (!board) return notify('请先选择货盘', true);
  openImportModal();
  huopanEditingBoard = board;
  $('huopan-modal-title').textContent = '配置货号列';
  $('huopan-file-select').hidden = true;
  $('huopan-import-save').textContent = '保存列配置';
  $('huopan-selected-name').textContent = `当前货盘：${board.name}`;
  $('huopan-inspect-status').textContent = '正在读取表格与已保存的列配置…';
  const version = huopanImportVersion;
  try {
    const data = await api('/api/huopan/boards/inspect', { board_id: board.id });
    if (version !== huopanImportVersion) return;
    huopanInspectSheets = data.sheets || [];
    huopanInspectSheets.sort((a, b) => Number(board.sheets.some(s => s.sheet === b.sheet)) - Number(board.sheets.some(s => s.sheet === a.sheet)));
    renderSheetConfig();
    $('huopan-inspect-status').textContent = '请根据列字母和表格预览指定货号列；保存后立即生效。';
    $('huopan-import-save').disabled = !huopanInspectSheets.length;
  } catch (error) { $('huopan-inspect-status').textContent = error.message; }
}

function renderSheetConfig() {
  $('huopan-sheet-config').innerHTML = '<p class="hint">由你指定读取哪一列，不自动识别“货号”表头，也不会自动改用 A 列。不需要的 Sheet 可以取消勾选。</p>' +
    huopanInspectSheets.map((sheet, i) => {
      const saved = huopanEditingBoard?.sheets.find(s => s.sheet === sheet.sheet);
      const enabled = !huopanEditingBoard || Boolean(saved);
      return `<div class="huopan-sheet-card" data-sheet-index="${i}">
        <label class="huopan-sheet-toggle"><input data-role="enabled" data-i="${i}" type="checkbox" ${enabled ? 'checked' : ''}>启用 Sheet：${esc(sheet.sheet)}</label>
        <div class="huopan-sheet-fields">
          <label>主题显示名<input data-role="label" data-i="${i}" type="text" value="${esc(saved?.label || sheet.sheet)}"></label>
          <label>货号所在列（必填）<input data-role="col" data-i="${i}" type="text" value="${esc(saved?.kuan_col || '')}" maxlength="3" placeholder="例如 B" autocomplete="off" spellcheck="false"></label>
          <label>表头所在行<input data-role="header" data-i="${i}" type="number" min="1" step="1" value="${esc(saved?.header_row || 1)}"></label>
        </div>
        <p class="huopan-column-note hint">${saved?.kuan_col ? `当前读取 ${esc(saved.kuan_col)} 列` : '请手动填写货号列字母，留空不能保存。'}</p>
        ${sheet.preview?.length ? `<details class="huopan-preview" ${enabled ? 'open' : ''}><summary>表格前 5 行预览（最多显示前 40 列）</summary>
          <div class="huopan-preview-scroll"><table><thead><tr><th>行号</th>${sheet.columns.map(c => `<th data-preview-col="${c}">${c} 列</th>`).join('')}</tr></thead><tbody>
          ${sheet.preview.map((row, n) => `<tr><th>${n + 1}</th>${sheet.columns.map((col, k) => `<td data-preview-col="${col}">${esc(row[k] || '')}</td>`).join('')}</tr>`).join('')}
          </tbody></table></div></details>` : ''}
      </div>`;
    }).join('');
  syncHuopanColumnPreview();
}

function syncHuopanColumnPreview() {
  document.querySelectorAll('.huopan-sheet-card').forEach(card => {
    const enabled = card.querySelector('[data-role="enabled"]').checked;
    const col = card.querySelector('[data-role="col"]').value.trim().toUpperCase();
    card.querySelectorAll('.huopan-sheet-fields input').forEach(input => { input.disabled = !enabled; });
    card.querySelectorAll('[data-preview-col]').forEach(cell => cell.classList.toggle('huopan-selected-column', enabled && cell.dataset.previewCol === col));
    card.querySelector('.huopan-column-note').textContent = !enabled ? '此 Sheet 不参与货盘检索。' :
      /^[A-Z]{1,3}$/.test(col) ? `仅读取 ${col} 列；其他列即使也叫“货号”也不会读取。` : '请手动填写货号列字母，留空不能保存。';
  });
}

async function saveNewBoard() {
  const sheets = [];
  for (const card of document.querySelectorAll('.huopan-sheet-card')) {
    if (!card.querySelector('[data-role="enabled"]').checked) continue;
    const i = Number(card.dataset.sheetIndex);
    const sheet = huopanInspectSheets[i].sheet;
    const label = card.querySelector('[data-role="label"]').value.trim() || sheet;
    const col = card.querySelector('[data-role="col"]').value.trim().toUpperCase();
    const header = Number(card.querySelector('[data-role="header"]').value);
    if (!/^[A-Z]{1,3}$/.test(col)) return notify(`Sheet「${sheet}」请明确填写货号列，例如 B`, true);
    if (!Number.isInteger(header) || header < 1) return notify(`Sheet「${sheet}」请填写有效表头行号`, true);
    sheets.push({ sheet, label, kuan_col: col, header_row: header });
  }
  if (!sheets.length) return notify('请至少启用一个 Sheet 并填写货号列', true);
  if (!huopanEditingBoard && (!huopanImportFile || !huopanImportName)) return notify('请先选择货盘文件夹', true);
  $('huopan-import-save').disabled = true;
  try {
    if (huopanEditingBoard) {
      await api('/api/huopan/boards/update', { board_id: huopanEditingBoard.id, sheets });
    } else {
      await api('/api/huopan/boards/add', { name: huopanImportName, file: huopanImportFile, sheets });
    }
    closeImportModal();
    await refreshHuopan();
    huopanBack();
    notify('货盘配置已保存，现在只读取各 Sheet 指定的货号列');
  } catch (error) {
    $('huopan-inspect-status').textContent = error.message;
    notify(error.message, true);
  } finally { $('huopan-import-save').disabled = false; }
}

document.addEventListener('click', (event) => {
  const themeBtn = event.target.closest('[data-huopan-theme]');
  if (themeBtn) { openHuopanTheme(themeBtn.dataset.huopanTheme); return; }
  const modelBtn = event.target.closest('[data-huopan-model]');
  if (modelBtn) {
    $('huopan-query').value = modelBtn.dataset.huopanModel;
    huopanSearch(modelBtn.dataset.huopanModel);
  }
});
$('huopan-back').addEventListener('click', huopanBack);
$('huopan-search-btn').addEventListener('click', () => huopanSearch());
$('huopan-query').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') huopanSearch();
});
$('huopan-board-select').addEventListener('change', (e) => switchHuopanBoard(e.target.value));
$('huopan-import-btn').addEventListener('click', openImportModal);
$('huopan-config-btn').addEventListener('click', openHuopanConfig);
$('huopan-sheet-config').addEventListener('input', syncHuopanColumnPreview);
$('huopan-sheet-config').addEventListener('change', syncHuopanColumnPreview);
$('huopan-delete-btn').addEventListener('click', deleteCurrentBoard);
$('huopan-import-cancel').addEventListener('click', closeImportModal);
$('huopan-folder').addEventListener('change', selectHuopanFolder);
$('huopan-workbook').addEventListener('change', inspectWorkbook);
$('huopan-import-save').addEventListener('click', saveNewBoard);

refreshHuopan();
