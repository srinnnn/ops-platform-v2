(() => {
  const key = 'dam-collage-v1-' + (window.currentBrandCode || 'ANTA');
  const rows = new Map();
  const layouts = new Set(['2x2','2x3','3x2','3x3']);
  let gridRows = 3, gridColumns = 3, basket = [], slots = Array(9).fill(null), busy = false;
  try { const saved = JSON.parse(localStorage.getItem(key)); if (saved) { basket = Array.isArray(saved.basket) ? saved.basket : []; if (layouts.has(saved.rows+'x'+saved.columns)) { gridRows=saved.rows; gridColumns=saved.columns; } slots = saved.slots?.length === gridRows*gridColumns ? saved.slots : Array(gridRows*gridColumns).fill(null); } } catch {}
  const id = row => String(row.filename || row.image_filename || row.dam_asset_id || row.sku);
  window.damSelection = {
    basket: () => structuredClone(basket),
    resolve: payload => structuredClone(payload.slot !== undefined ? slots[payload.slot] : payload.basket !== undefined ? basket[payload.basket] : rows.get(payload.id)),
  };
  const e = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const source = row => {
    const path = '/api/vector/image?filename=' + encodeURIComponent(row.filename || row.image_filename) + '&brand=' + encodeURIComponent(window.currentBrandCode || 'ANTA');
    return window.p2Path?.(path) ?? path;
  };
  window.collageAttributes = row => {
    const value = id(row); rows.set(value, structuredClone(row));
    return `draggable="true" data-collage-id="${e(value)}"`;
  };
  const status = message => { document.getElementById('collage-status').textContent = message; notify(message); };
  function render() {
    window.damDownloads.clear('collage-downloads');
    try { localStorage.setItem(key, JSON.stringify({basket, slots, rows:gridRows, columns:gridColumns})); } catch { status('浏览器保存空间不足，当前选图仍可继续使用'); }
    document.getElementById('collage-count').textContent = basket.length;
    document.getElementById('collage-items').innerHTML = basket.map((row, i) => `<div class="collage-item" draggable="true" data-basket="${i}"><img src="${e(source(row))}" alt="${e(id(row))}" referrerpolicy="no-referrer"><span>${e(id(row))}</span><button class="collage-remove" data-remove-basket="${i}" aria-label="移除选图">×</button></div>`).join('');
    const layoutSelect = document.getElementById('collage-layout');
    layoutSelect.value = gridRows+'x'+gridColumns; layoutSelect.disabled = busy;
    document.getElementById('collage-grid').style.gridTemplateColumns = `repeat(${gridColumns},minmax(0,1fr))`;
    document.getElementById('collage-grid').innerHTML = slots.map((row, i) => `<div class="collage-slot" data-slot="${i}" ${row ? 'draggable="true"' : ''}>${row ? `<img src="${e(source(row))}" alt="${e(id(row))}" referrerpolicy="no-referrer"><button class="collage-remove" data-remove-slot="${i}" aria-label="移除拼图图片">×</button>` : '拖入图片'}<span class="collage-number">${i+1}</span></div>`).join('');
    document.getElementById('collage-download').disabled = busy || slots.some(row => !row);
    document.getElementById('collage-status').textContent = `已放入 ${slots.filter(Boolean).length}/${slots.length} 张图片（${gridRows} 行 × ${gridColumns} 列）；可下载 PNG 和 Excel 到你的电脑。`;
  }
  function fillInSelectionOrder() {
    for (const row of basket) {
      if (slots.some(item => item && id(item) === id(row))) continue;
      const index = slots.indexOf(null);
      if (index < 0) break;
      slots[index] = structuredClone(row);
    }
  }
  function add(row) {
    if (!row) return;
    if (basket.some(item => id(item) === id(row))) return status('这张图片已在选图框中');
    basket.push(structuredClone(row)); fillInSelectionOrder(); render();
  }
  document.addEventListener('dragstart', event => {
    if (busy) return event.preventDefault();
    const card = event.target.closest('[data-collage-id], [data-basket], [data-slot]');
    if (!card) return;
    const payload = card.hasAttribute('data-slot') ? {slot:Number(card.dataset.slot)} : card.hasAttribute('data-basket') ? {basket:Number(card.dataset.basket)} : {id:card.dataset.collageId};
    event.dataTransfer.setData('application/x-dam-collage', JSON.stringify(payload));
    event.dataTransfer.effectAllowed = 'copyMove';
  });
  document.addEventListener('dragover', event => {
    const target = event.target.closest('#collage-basket, [data-slot]');
    if (target && !busy && Array.from(event.dataTransfer.types).includes('application/x-dam-collage')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }
  });
  document.addEventListener('drop', event => {
    const target = event.target.closest('[data-slot], #collage-basket');
    if (!target || busy) return;
    const raw = event.dataTransfer.getData('application/x-dam-collage'); if (!raw) return;
    event.preventDefault();
    let data; try { data = JSON.parse(raw); } catch { return; }
    const row = data.slot !== undefined ? slots[data.slot] : data.basket !== undefined ? basket[data.basket] : rows.get(data.id);
    if (!row) return;
    if (!target.hasAttribute('data-slot')) return add(row);
    const index = Number(target.dataset.slot);
    if (data.slot !== undefined) [slots[index], slots[data.slot]] = [slots[data.slot], slots[index]];
    else { const existing = slots.findIndex(item => item && id(item) === id(row)); if (existing >= 0) [slots[index], slots[existing]] = [slots[existing], slots[index]]; else slots[index] = structuredClone(row); }
    render();
  });
  document.addEventListener('click', event => {
    const button = event.target.closest('button'); if (!button || busy) return;
    if (button.hasAttribute('data-add-collage')) add(rows.get(button.dataset.addCollage));
    if (button.hasAttribute('data-remove-basket')) { basket.splice(Number(button.dataset.removeBasket),1); render(); }
    if (button.hasAttribute('data-remove-slot')) { slots[Number(button.dataset.removeSlot)] = null; render(); }
  });
  const observer = new MutationObserver(() => {
    document.querySelectorAll('[data-collage-id]').forEach(card => {
      if (card.querySelector('.collage-add')) return;
      const button = document.createElement('button'); button.type='button'; button.className='button collage-add'; button.textContent='加入选图'; button.dataset.addCollage=card.dataset.collageId; card.append(button);
    });
  });
  for (const name of ['search-results','image-search-results','huopan-results']) observer.observe(document.getElementById(name), {childList:true,subtree:true});
  document.getElementById('collage-open').onclick = () => document.querySelector('[data-tab="collage"]').click();
  document.getElementById('basket-clear').onclick = () => { if (!busy) { basket=[]; render(); } };
  document.getElementById('collage-clear').onclick = () => { if (!busy) { slots=Array(gridRows*gridColumns).fill(null); render(); } };
  document.getElementById('collage-fill').onclick = () => {
    if (busy) return;
    fillInSelectionOrder(); render();
  };
  document.getElementById('collage-layout').onchange = event => {
    if (busy || !layouts.has(event.target.value)) return;
    [gridRows,gridColumns] = event.target.value.split('x').map(Number);
    const count=gridRows*gridColumns;
    // Keep overflow in the shared basket, including images dropped directly on the grid.
    for (const row of slots.slice(count)) if (row && !basket.some(item=>id(item)===id(row))) basket.push(structuredClone(row));
    slots=slots.slice(0,count);while(slots.length<count)slots.push(null);
    fillInSelectionOrder();render();
  };
  document.getElementById('collage-download').onclick = async () => {
    if(busy || slots.some(row=>!row))return;
    busy=true;render();status('正在生成拼图 PNG 和 Excel…');
    try{
      await window.damDownloads.prepare('/api/collage/download',{images:slots,rows:gridRows,columns:gridColumns},'collage-downloads');
      status('文件已生成，请在下方下载到你的电脑');
    }catch(error){status(error.message);}
    finally{busy=false;document.getElementById('collage-layout').disabled=false;document.getElementById('collage-download').disabled=slots.some(row=>!row);}
  };
  if (slots.every(row => !row)) fillInSelectionOrder();
  render();
})();

