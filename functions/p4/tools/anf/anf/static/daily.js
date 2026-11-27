'use strict';
(() => {
  const byId = id => document.getElementById(id);
  const slots = [
    {id:'current-traffic', title:'本期流量', kind:'TRAFFIC', prior:false},
    {id:'prior-traffic', title:'去年流量', kind:'TRAFFIC', prior:true},
    {id:'current-price', title:'本期价格标签', kind:'PRICE', prior:false},
    {id:'prior-price', title:'去年价格标签', kind:'PRICE', prior:true},
    {id:'current-orders', title:'本期订单', kind:'ORDERS', prior:false, trade:true},
    {id:'prior-orders', title:'去年订单', kind:'ORDERS', prior:true, trade:true},
    {id:'current-refunds', title:'本期退款', kind:'REFUNDS', prior:false, trade:true},
    {id:'prior-refunds', title:'去年退款', kind:'REFUNDS', prior:true, trade:true},
  ];
  const states = {ANF:{}, HCO:{}};
  const inputBrands = ['ANF','HCO'];
  const brandNode = (brand,id) => byId(brand === 'ANF' ? id : 'hco-'+id);
  function selectedBrands() {
    const range=byId('daily-brand').value;
    if(range==='BOTH') return ['ANF','HCO'];
    if(inputBrands.includes(range)) return [range];
    throw new Error('请选择本次报数店铺');
  }
  const connectionSummary = () => selectedBrands().map(brand=>brand+'：'+connections[brand]).join('；');
  const connections = {ANF:'后台未连接。检查文件不需要登录。', HCO:'后台未连接。检查文件不需要登录。'};
  let priorManuallyEdited = false;
  let connecting = false;
  let capabilities = {report_generation:false, platform_collection:false};
  let activeJob = null;
  let viewedId = null;
  let renderedId = null;
  let starting = false;
  let saving = false;
  let historyPage = 1;
  let logPage = 1;
  let historyVersion = 0;
  let logVersion = 0;
  const editors = new Map();
  const terminal = job => !['PENDING','RUNNING'].includes(job.state) && !job.browser_busy;
  function slotState(brand, id) {
    if (!states[brand][id]) states[brand][id] = {files:[], busy:false, version:0, message:'尚未选择文件', error:false};
    return states[brand][id];
  }
  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function parseDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
  }
  const dateString = date => date.toISOString().slice(0, 10);
  function yesterdayShanghai() {
    const parts = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit'}).formatToParts(new Date());
    const value = type => parts.find(part => part.type === type).value;
    const today = parseDate(`${value('year')}-${value('month')}-${value('day')}`);
    today.setUTCDate(today.getUTCDate() - 1);
    return dateString(today);
  }
  function defaultPrior(value) {
    const current = parseDate(value);
    if (!current) return '';
    const year = current.getUTCFullYear();
    const candidate = parseDate(`${String(year - 1).padStart(4, '0')}${value.slice(4)}`);
    if (!candidate) return ''; // Leap-day comparison must be selected explicitly.
    if (year === 2026 && value <= '2026-11-12') candidate.setUTCDate(candidate.getUTCDate() + 1);
    return dateString(candidate);
  }
  function updateDates(reset = false) {
    byId('daily-files-complete').checked = false;
    if (reset || !priorManuallyEdited) {
      byId('daily-prior-date').value = defaultPrior(byId('daily-date').value);
      priorManuallyEdited = false;
    }
    const current = parseDate(byId('daily-date').value);
    const prior = parseDate(byId('daily-prior-date').value);
    byId('daily-date-hint').textContent = !current ? '请选择有效报数日期。' : !prior
      ? '去年没有相同日历日期或日期尚未选择，请手动指定对比日。'
      : `本期 ${byId('daily-date').value}，对比 ${byId('daily-prior-date').value}；支付范围为本期日00:00至次日00:00（北京时间）。${priorManuallyEdited ? '已使用手动对比日期。' : '已使用默认对比日期，可修改。'}`;
    renderAll();
  }
  async function request(url, options) {
    let response;
    try { response = await fetch(url, options); }
    catch (_) { throw new Error('无法连接本机服务，请确认软件仍在运行。'); }
    let payload;
    try { payload = await response.json(); }
    catch (_) { throw new Error('服务返回内容无法识别，请稍后重试。'); }
    if (!response.ok) throw new Error(typeof payload.message === 'string' ? payload.message : typeof payload.detail === 'string' ? payload.detail : '请求未完成，请检查文件格式及所选品牌。');
    return payload;
  }
  function renderSheet(sheet, slot) {
    if (!sheet.valid) return element('li', `${sheet.name}：未通过检查。${sheet.error || '请检查必需表头、重复字段或歧义。'}`, 'daily-warning');
    if (slot.kind === 'TRAFFIC') {
      const meta = sheet.metadata;
      const requested = byId(slot.prior ? 'daily-prior-date' : 'daily-date').value;
      const covered = Array.isArray(meta.dates) && meta.dates.includes(requested);
      return element('li', `${sheet.name}：${meta.row_count}天，${meta.date_start} 至 ${meta.date_end}。${meta.duplicate_rows ? `已识别${meta.duplicate_rows}条完全重复数据。` : ''}${requested ? (covered ? '覆盖所选日期。' : '未覆盖所选日期。') : '请先指定日期。'}${meta.brand_verification === 'OPERATOR_SELECTED' ? '品牌由业务选择，文件名未提供品牌证明。' : '文件名品牌与选择一致。'}`, covered ? '' : 'daily-warning');
    }
    if (slot.trade) {
      const meta = sheet.metadata;
      const brandProof = {OPERATOR_SELECTED:'业务选择，订单文件不含店铺字段',
        STORE_CODE_VERIFIED:'退款文件店铺编码已核对',EMPTY_EXPORT:'空退款导出，品牌由业务选择'};
      return element('li', `${sheet.name}：${meta.row_count}条商品明细。${meta.payment_date ? `支付日 ${meta.payment_date}；${meta.order_count}笔订单，${meta.eligible_rows}条符合小程序范围。` : `${meta.refund_count}笔退款单；退款时间 ${meta.refund_time_start || '空'} 至 ${meta.refund_time_end || '空'}。`}品牌依据：${brandProof[meta.source_brand_proof] || '来源依据未识别，请核查'}。`);
    }
    const flags = sheet.flag_values.map(row => `${row.value} ${row.count}行`).join('、') || '未读取到标签值';
    const brands = sheet.brand_values.map(row => `${row.value} ${row.count}行`).join('、');
    return element('li', `${sheet.name}：结构有效，${sheet.row_count}行；${flags}。品牌：${brands}。结构有效不代表标签齐全，尚未匹配报数日期。`);
  }
  function renderSlot(slot, brand) {
    const state = slotState(brand, slot.id);
    const section = brandNode(brand,`slot-${slot.id}`);
    section.setAttribute('aria-busy', String(state.busy));
    brandNode(brand,`file-${slot.id}`).disabled = state.busy;
    const status = brandNode(brand,`status-${slot.id}`);
    status.textContent = state.message;
    status.className = `hint daily-input-status${state.error ? ' daily-slot-error' : ''}`;
    const list = brandNode(brand,`results-${slot.id}`);
    list.replaceChildren();
    for (const file of state.files) {
      const entry = element('div', undefined, 'daily-file-result');
      entry.append(element('strong', file.file_name));
      const useLabel = element('label', undefined, 'daily-use-file');
      if (file.expired) entry.append(element('p','原始订单或退款暂存已清理。请重新上传，再用于新的日报任务。','daily-warning'));
      const use = element('input'); use.type = 'checkbox'; use.checked = file.enabled !== false; use.disabled = Boolean(file.expired);
      use.addEventListener('change', () => {file.enabled = use.checked; byId('daily-files-complete').checked = false; validateGeneration();});
      useLabel.append(use, document.createTextNode(' 用于本次日报')); entry.append(useLabel);
      const choiceLabel = element('label', '使用的工作表');
      const choice = element('select'); choice.setAttribute('aria-label', `${file.file_name} 使用的工作表`);
      choice.append(new Option('请选择一张工作表', ''));
      for (const sheet of file.sheets.filter(sheet => sheet.valid)) choice.append(new Option(sheet.name, sheet.name));
      choice.value = file.selected_sheet || '';
      choice.disabled = Boolean(file.expired);
      choice.addEventListener('change', () => {file.selected_sheet = choice.value; byId('daily-files-complete').checked = false; validateGeneration();});
      choiceLabel.append(choice); entry.append(choiceLabel);
      if (slot.kind === 'PRICE') {
        const yearLabel = element('label', '生效区间所属年份');
        const year = element('input'); year.type = 'number'; year.min = '1'; year.max = '9999'; year.value = file.period_year || '';
        year.setAttribute('aria-label', `${file.file_name} 生效区间所属年份`);
        year.addEventListener('input', () => {file.period_year = Number(year.value); validateGeneration();});
        yearLabel.append(year); entry.append(yearLabel);
      }
      const sheets = element('ul');
      for (const sheet of file.sheets) sheets.append(renderSheet(sheet, slot));
      entry.append(sheets);
      list.append(entry);
    }
  }
  function renderAll() {
    const selected=selectedBrands();
    for(const brand of inputBrands) {
      byId('daily-data-'+brand).hidden=!selected.includes(brand);
      byId('daily-trade-'+brand).hidden=!selected.includes(brand);
      for(const slot of slots) renderSlot(slot,brand);
      const priorAvailable=brandNode(brand,'daily-prior-cancellation').checked;
      brandNode(brand,'slot-prior-refunds').hidden=!priorAvailable;
      brandNode(brand,'daily-prior-exported').parentElement.hidden=!priorAvailable;
    }
    for(const fields of document.querySelectorAll('.file-export-options')) fields.hidden=byId('daily-trade-source').value!=='FILES';
    byId('daily-input-count').textContent=selected.map(brand=>brand+' 已检查'+slots.reduce((n,slot)=>n+slotState(brand,slot.id).files.length,0)+'份').join('；');
    byId('daily-scope-summary').textContent='本次生成：'+selected.map(brand=>brand+'微信小程序旗舰店').join(' + ')+' · '+byId('daily-date').value+'；生成范围自动继承顶部选择。';
    byId('daily-connection').textContent=connectionSummary();
    validateGeneration();
  }
  async function uploadFiles(slot, files, brand) {
    if (!files.length) return;
    const state = slotState(brand, slot.id);
    const version = ++state.version;
    state.busy = true;
    state.error = false;
    let failed = 0;
    const failures = [];
    for (let index = 0; index < files.length; index++) {
      if (state.version !== version) break;
      state.message = `读取中… ${index + 1}/${files.length}：${files[index].name}`;
      renderSlot(slot,brand);
      try {
        const form = new FormData();
        form.append('file', files[index]); form.append('kind', slot.kind); form.append('brand', brand);
        if (slot.kind === 'ORDERS') form.append('payment_date', byId(slot.prior ? 'daily-prior-date' : 'daily-date').value);
        const result = await request('/api/daily-inputs', {method:'POST', body:form});
        if (state.version === version) {
          const valid = result.sheets.filter(sheet => sheet.valid);
          const requestedDate = byId(slot.prior ? 'daily-prior-date' : 'daily-date').value;
          result.selected_sheet = slot.kind !== 'PRICE' && valid.length === 1
            && (slot.kind !== 'TRAFFIC' || valid[0].metadata.dates.includes(requestedDate)) ? valid[0].name : '';
          result.period_year = Number(requestedDate.slice(0,4)); result.enabled = true;
          if (slot.kind === 'ORDERS') state.files = [result]; else state.files.push(result);
          byId('daily-files-complete').checked = false;
        }
      } catch (error) {
        failed++;
        failures.push(`${files[index].name}：${error.message}`);
        if (state.version === version) { state.message = failures.join('；'); state.error = true; }
      }
    }
    if (state.version !== version) return;
    state.busy = false;
    if (!failed) state.message = `输入检查完成，本次${files.length}份。正式日报尚未生成。`;
    else state.message = `本次${files.length - failed}份已检查，${failed}份未通过。${failures.join('；')}`;
    renderAll();
  }
  for (const brand of inputBrands) for (const slot of slots) {
    const idFor=name=>brand==='ANF'?name:'hco-'+name;
    const section = element('section', undefined, 'daily-input-slot');
    section.id = idFor(`slot-${slot.id}`); section.setAttribute('aria-busy', 'false');
    const label = element('label', brand+' · '+slot.title, 'field-title'); label.htmlFor = idFor(`file-${slot.id}`);
    const input = element('input'); input.type = 'file'; input.multiple = slot.kind !== 'ORDERS'; input.accept = '.xlsx'; input.id = label.htmlFor;
    input.setAttribute('aria-describedby', idFor(`status-${slot.id}`));
    input.addEventListener('change', () => { const files = [...input.files]; input.value = ''; void uploadFiles(slot, files, brand); });
    const status = element('p', '尚未选择文件', 'hint daily-input-status'); status.id = idFor(`status-${slot.id}`); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const results = element('div'); results.id = idFor(`results-${slot.id}`);
    section.append(label, input, status, results); brandNode(brand,slot.trade ? 'daily-trade-slots' : 'daily-slots').append(section);
  }
  byId('daily-date').value = yesterdayShanghai();
  byId('daily-date').addEventListener('change', () => updateDates());
  byId('daily-prior-date').addEventListener('input', () => { priorManuallyEdited = true; updateDates(); });
  byId('daily-reset-date').addEventListener('click', () => updateDates(true));
  for(const brand of inputBrands) {
    brandNode(brand,'daily-confirmed-genders').addEventListener('input',validateGeneration);
    brandNode(brand,'daily-prior-cancellation').addEventListener('change',renderAll);
    for(const id of ['daily-current-exported','daily-prior-exported']) brandNode(brand,id).addEventListener('change',validateGeneration);
  }
  byId('daily-include-rprl').addEventListener('change',validateGeneration);
  byId('daily-brand').addEventListener('change',()=>{byId('daily-files-complete').checked=false;renderAll();});
  byId('daily-connect').addEventListener('click',async()=>{
    if(connecting)return;
    const brands=selectedBrands();let currentBrand=brands[0];connecting=true;validateGeneration();
    const button=byId('daily-connect');button.disabled=true;button.textContent='连接中…';button.setAttribute('aria-busy','true');
    try {
      for(const brand of brands) {
        currentBrand=brand;
        connections[brand]='连接中…请查看专用Chrome';byId('daily-connection').textContent=connectionSummary();
        const result=await request('/api/session/connect?brand='+encodeURIComponent(brand),{method:'POST'});
        connections[brand]=result.message || (result.status==='CONNECTED'?'已连接':'等待手动登录');
        if(result.status!=='CONNECTED')break;
      }
    } catch(error) {connections[currentBrand]=error.message;}
    finally {connecting=false;button.disabled=false;button.textContent='连接后台';button.setAttribute('aria-busy','false');renderAll();}
  });
  function chosenFiles(brand, id) {
    const state = slotState(brand, id);
    if (state.busy) throw new Error(`${brand}资料正在读取，请等待完成。`);
    const files = state.files.filter(file => file.enabled !== false && !file.expired);
    if (!files.length) throw new Error(`请为${brand}准备${slots.find(slot => slot.id === id).title}。`);
    for (const file of files) if (!file.selected_sheet) throw new Error(`请选择${brand}文件“${file.file_name}”的工作表。`);
    return files;
  }
  function periodInputs(brand, prior) {
    const prefix = prior ? 'prior' : 'current';
    const day = byId(prior ? 'daily-prior-date' : 'daily-date').value;
    const traffic = chosenFiles(brand, `${prefix}-traffic`).map(file => {
      const sheet = file.sheets.find(sheet => sheet.name === file.selected_sheet);
      if (!sheet.metadata.dates.includes(day)) throw new Error(`${brand}流量文件未覆盖${day}。`);
      return {input_id:file.input_id, sheet_name:file.selected_sheet};
    });
    const priceState = slotState(brand, `${prefix}-price`);
    const priceFiles = byId('daily-include-rprl').checked ? chosenFiles(brand, `${prefix}-price`) : priceState.files.filter(f=>f.enabled!==false && !f.expired);
    const prices = priceFiles.map(file => {
      const sheet = file.sheets.find(sheet => sheet.name === file.selected_sheet);
      if (!sheet.brand_values.some(row => row.value === brand && row.count > 0)) throw new Error(`所选价格工作表不包含${brand}，请重新选择。`);
      if (!Number.isInteger(file.period_year) || file.period_year < 1 || file.period_year > 9999) throw new Error('请明确价格生效区间所属年份。');
      return {input_id:file.input_id, sheet_name:file.selected_sheet, period_year:file.period_year, column_mapping:null};
    });
    const genders={};
    for (const line of brandNode(brand,'daily-confirmed-genders').value.split(/\r?\n/).filter(x=>x.trim())) {
      const match=line.trim().match(/^([^=]+)=(男|女)$/);
      if (!match) throw new Error('性别确认请按 完整款号=男 或 完整款号=女 填写');
      const code=match[1].trim();if(genders[code] && genders[code]!==match[2]) throw new Error('同款号性别确认冲突');genders[code]=match[2];
    }
    const available=!prior || brandNode(brand,'daily-prior-cancellation').checked;
    const result = {traffic, prices, confirmed_genders:genders, cancellation_data_available:available, order_input_id:null, refund_input_ids:[]};
    if (byId('daily-trade-source').value === 'FILES') {
      const orders = chosenFiles(brand, `${prefix}-orders`);
      if (orders.length !== 1) throw new Error('每个品牌、每个支付日请选择一份订单文件。');
      if (orders[0].sheets[0].metadata.payment_date !== day) throw new Error(`${brand}订单支付日与所选日期不一致，请重新上传。`);
      result.order_input_id = orders[0].input_id;
      if (available) {
        result.refund_input_ids = chosenFiles(brand, `${prefix}-refunds`).map(file => file.input_id);
        const exported=brandNode(brand,prior ? 'daily-prior-exported':'daily-current-exported').value;
        if(!exported) throw new Error('请填写退款文件真实导出时间');
        result.refund_exported_at=exported.length===16 ? exported+':00+08:00':exported+'+08:00';
      }
    }
    return result;
  }
  function buildRequest() {
    if (!parseDate(byId('daily-date').value) || !parseDate(byId('daily-prior-date').value)) throw new Error('请先确认本期与去年对比日期。');
    const brands = selectedBrands();
    if (!brands.length) throw new Error('至少选择一个生成品牌。');
    const source = byId('daily-trade-source').value;
    if (source === 'PLATFORM' && !capabilities.platform_collection) throw new Error('当前版本的平台采集尚未开放，可选择文件导入。');
    const periods = brands.map(brand => ({brand, current:periodInputs(brand,false), prior:periodInputs(brand,true)}));
    if (source === 'FILES' && !byId('daily-files-complete').checked) throw new Error('请确认订单与取消文件完整后再生成。');
    return {report_date:byId('daily-date').value, comparison_date:byId('daily-prior-date').value,
      brands:periods, include_rprl:byId('daily-include-rprl').checked, trade_source:source, files_complete:source === 'FILES' && byId('daily-files-complete').checked};
  }
  function validateGeneration() {
    const button = byId('daily-start');
    let reason = '';
    if (!capabilities.report_generation) reason = '平台及计算契约验证中，当前可检查输入，尚不能生成正式日报。';
    else if (connecting) reason = '正在连接所选店铺，请等待连接完成。';
    else if (starting || activeJob && !terminal(activeJob)) reason = activeJob?.browser_busy ? '上个任务仍占用专用浏览器，请等待释放；必要时手动检查或关闭专用Chrome，不会自动重试。' : '日报正在执行，请等待完成。';
    else { try { buildRequest(); } catch (error) { reason = error.message; } }
    byId('daily-brand').disabled=connecting || starting || Boolean(activeJob && !terminal(activeJob));
    byId('daily-connect').disabled=connecting || starting || Boolean(activeJob && !terminal(activeJob));
    if(!starting) button.textContent=selectedBrands().length===2?'生成两店日报':'生成'+selectedBrands()[0]+'日报';
    button.disabled = Boolean(reason);
    byId('daily-start-hint').textContent = reason || '输入已就绪，点击后创建新任务，不覆盖历史结果。';
  }
  function updateSource() {
    byId('daily-trade-files').hidden = byId('daily-trade-source').value !== 'FILES';
    byId('daily-files-complete').checked = false;
    renderAll();
  }
  byId('daily-trade-source').addEventListener('change', updateSource);
  byId('daily-files-complete').addEventListener('change', validateGeneration);
  function editorState(job) {
    if (!editors.has(job.report_id)) editors.set(job.report_id, {text:'', revision:0, dirty:false});
    const edit = editors.get(job.report_id);
    if (!edit.dirty) {
      edit.text = job.has_manual_draft || job.draft_revision > 0 ? job.draft_text || '' : job.report_text || '';
      edit.revision = job.draft_revision || 0;
    }
    return edit;
  }
  function renderJob(job) {
    if (!job || job.report_id !== viewedId) return;
    if (renderedId !== viewedId) {
      byId('daily-remote-draft').hidden = true; byId('daily-remote-draft-text').textContent = '';
      renderedId = viewedId;
    }
    byId('daily-result-panel').hidden = false;
    const badge = byId('daily-task-state');
    const names = {PENDING:'等待执行',RUNNING:'正在执行',COMPLETED:'执行完成',PARTIAL:'部分完成',FAILED:'未完成',WAITING_FOR_OPERATOR:'等待手动登录',INTERRUPTED:'异常中断'};
    const results = Object.values(job.results || {});
    const knownResults = results.length > 0 && results.every(result => result.current?.status === 'COMPLETE'
      && (!result.prior && !job.request?.comparison_date || result.prior?.status === 'COMPLETE'));
    badge.textContent = job.state === 'COMPLETED' && !knownResults ? '执行结束，部分数据未知' : names[job.state] || '状态未知';
    badge.className = `badge ${job.state === 'COMPLETED' && knownResults && job.archive_status !== 'FAILED' ? 'success' : job.state === 'RUNNING' || job.state === 'PENDING' ? 'neutral' : 'warning'}`;
    byId('daily-progress').textContent = job.progress || '';
    const errors = byId('daily-errors'); errors.replaceChildren();
    for (const error of job.errors || []) errors.append(element('p', `${error.phase || '任务'}：${error.message || '未完成'}`, 'error-item'));
    if (job.archive_status === 'FAILED') errors.append(element('p','记录或文字文件保存不完整，请查看错误并检查安装目录权限。','error-item'));
    if (job.browser_busy) errors.append(element('p','专用浏览器仍在处理，上个任务释放前不能启动新采集。请查看Chrome；不会自动重跑。','hint'));
    const periods = byId('daily-period-results'); periods.replaceChildren();
    for (const [brand, result] of Object.entries(job.results || {})) {
      const statuses = ['current','prior'].map(key => `${key === 'current' ? '本期' : '去年'}：${result[key]?.status === 'COMPLETE' ? '计算完成' : '未完成'}`);
      periods.append(element('p', `${brand} · ${statuses.join('；')}`, 'hint'));
      for (const key of ['current','prior']) {
        const issues = result[key]?.validation_issues;
        if (!Array.isArray(issues) || !issues.length) continue;
        const details = element('details');
        details.append(element('summary', `${brand} ${key === 'current' ? '本期' : '去年'}价格标签待处理：${issues.length}项`));
        const list = element('ul');
        for (const issue of issues.slice(0,100)) list.append(element('li', `${issue.code || '商品未识别'}${issue.sheet_name ? ` · ${issue.sheet_name}` : ''}${issue.row_number ? ` 第${issue.row_number}行` : ''}：${issue.reason || '需要核查'}`));
        details.append(list);
        if (issues.length > 100) details.append(element('p', `当前展示前100项；完整${issues.length}项已保存在本任务计算依据中。`, 'hint'));
        periods.append(details);
      }
    }
    byId('daily-task-details').textContent = `任务 ${job.report_id} · 支付日 ${job.report_date || job.request?.report_date || '未记录'}${job.timings?.total_seconds !== undefined ? ` · 耗时${job.timings.total_seconds}秒` : ''}`;
    byId('daily-computed-text').textContent = job.report_text || '暂无正式计算文字。';
    const edit = editorState(job);
    if (byId('daily-editor').value !== edit.text) byId('daily-editor').value = edit.text;
    byId('daily-editor').disabled = !job.report_text && !job.has_manual_draft;
    byId('daily-copy').disabled = !edit.text;
    byId('daily-save-draft').disabled = !edit.dirty || saving || byId('daily-editor').disabled;
    byId('daily-draft-status').textContent = edit.dirty ? '有未保存修改。后台进度更新不会覆盖当前编辑。' : `修改稿版本 ${edit.revision}；原始计算文字单独保留。`;
    validateGeneration();
  }
  function applyConsumedSources(job) {
    if (!Array.isArray(job.consumed_trade_input_ids)) return;
    const consumed = new Set(job.consumed_trade_input_ids);
    let changed = false;
    for (const brand of ['ANF','HCO']) for (const slot of slots.filter(item => item.trade)) {
      const state = slotState(brand,slot.id);
      for (const file of state.files) if (consumed.has(file.input_id) && !file.expired) {
        file.expired = true; file.enabled = false; changed = true;
        state.message = '任务使用过的原始暂存已清理；新任务请重新上传订单及退款。';
      }
    }
    if (changed) {byId('daily-files-complete').checked = false; renderAll();}
  }
  async function poll(id) {
    try {
      const job = await request(`/api/daily-reports/${encodeURIComponent(id)}`);
      activeJob = job;
      applyConsumedSources(job);
      if (viewedId === id) renderJob(job);
      validateGeneration();
      if (!terminal(job)) setTimeout(() => void poll(id), 1000);
      else void loadHistory();
    } catch (error) {
      if (viewedId === id) byId('daily-progress').textContent = `进度读取中断：${error.message} 可重新打开此任务；不会自动重新采集。`;
      validateGeneration();
    }
  }
  async function openReport(id) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('任务编号无效。');
    viewedId = id;
    logPage = 1; byId('daily-log-list').replaceChildren();
    const job = await request(`/api/daily-reports/${id}`);
    if (viewedId !== id) return;
    applyConsumedSources(job);
    history.replaceState(null,'',`/daily?report=${id}`);
    if (!terminal(job)) { activeJob = job; void poll(id); }
    renderJob(job);
  }
  byId('daily-start').addEventListener('click', async () => {
    if (starting || byId('daily-start').disabled) return;
    starting = true; const button = byId('daily-start'); button.textContent = '创建中…'; button.setAttribute('aria-busy','true'); validateGeneration();
    try {
      const payload = buildRequest();
      const job = await request('/api/daily-reports',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      activeJob = job; viewedId = job.report_id;
      history.replaceState(null,'',`/daily?report=${job.report_id}`);
      renderJob(job); void poll(job.report_id);
    } catch (error) { byId('daily-start-hint').textContent = error.message; }
    finally { starting = false; button.setAttribute('aria-busy','false'); validateGeneration(); }
  });
  byId('daily-editor').addEventListener('input', () => {
    const edit = editors.get(viewedId); if (!edit) return;
    edit.text = byId('daily-editor').value; edit.dirty = true;
    byId('daily-copy').disabled = !edit.text; byId('daily-save-draft').disabled = saving;
    byId('daily-draft-status').textContent = '有未保存修改。后台进度更新不会覆盖当前编辑。';
  });
  byId('daily-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(byId('daily-editor').value); byId('daily-draft-status').textContent = '已复制；请由业务检查后自行发送。'; }
    catch (_) { byId('daily-editor').focus(); byId('daily-editor').select(); byId('daily-draft-status').textContent = '请按Ctrl+C复制选中的文字。'; }
  });
  byId('daily-save-draft').addEventListener('click', async () => {
    const id = viewedId, edit = editors.get(id); if (!edit || saving || !edit.dirty) return;
    const text = edit.text; saving = true; const button = byId('daily-save-draft'); button.disabled = true; button.textContent = '保存中…'; button.setAttribute('aria-busy','true');
    try {
      const saved = await request(`/api/daily-reports/${id}/draft`, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,expected_revision:edit.revision})});
      edit.revision = saved.draft_revision; if (edit.text === text) edit.dirty = false;
      if (viewedId === id) renderJob(saved);
    } catch (error) { if (viewedId === id) byId('daily-draft-status').textContent = `${error.message} 当前修改仍保留，请重新打开记录核对版本后再保存。`; }
    finally { saving = false; button.textContent = '保存修改稿'; button.setAttribute('aria-busy','false'); button.disabled = !editors.get(viewedId)?.dirty; }
  });
  byId('daily-refresh-draft').addEventListener('click', async () => {
    const id = viewedId, edit = editors.get(id); if (!edit) return;
    const button = byId('daily-refresh-draft'); button.disabled = true; button.setAttribute('aria-busy','true');
    try {
      const latest = await request(`/api/daily-reports/${id}`); if (viewedId !== id) return;
      edit.revision = latest.draft_revision || 0;
      byId('daily-remote-draft').hidden = false; byId('daily-remote-draft').open = true;
      byId('daily-remote-draft-text').textContent = latest.has_manual_draft || latest.draft_revision > 0 ? latest.draft_text || '' : latest.report_text || '';
      byId('daily-draft-status').textContent = `已读回最新版本${edit.revision}，本地修改仍保留。请对照最新稿核对后再保存。`;
      byId('daily-save-draft').disabled = !edit.dirty || saving;
    } catch (error) { byId('daily-draft-status').textContent = error.message; }
    finally {button.disabled = false; button.setAttribute('aria-busy','false');}
  });
  async function loadHistory() {
    const version = ++historyVersion; const button = byId('daily-history-load'); button.disabled = true; button.setAttribute('aria-busy','true'); button.textContent = '读取中…';
    const params = new URLSearchParams({page:String(historyPage),page_size:'20'});
    for (const [id,key] of [['daily-history-brand','brand'],['daily-history-start','start_date'],['daily-history-end','end_date']]) if (byId(id).value) params.set(key,byId(id).value);
    try {
      const result = await request(`/api/daily-reports?${params}`); if (version !== historyVersion) return;
      const list = byId('daily-history-list'); list.replaceChildren();
      for (const item of result.items || []) {
        const row = element('div', undefined, 'daily-history-row');
        const historyStates = {PENDING:'等待执行',RUNNING:'正在执行',COMPLETED:'已完成',PARTIAL:'部分完成',FAILED:'未完成',WAITING_FOR_OPERATOR:'等待手动登录',INTERRUPTED:'异常中断'};
        row.append(element('p',`${item.report_date || '日期未知'} · ${(item.brands || []).map(brand => typeof brand === 'string' ? brand : brand.brand).join(' / ')} · ${item.record_status === 'CORRUPT' ? '记录损坏' : historyStates[item.state] || '状态未知'}`));
        if (item.record_status !== 'CORRUPT') { const open = element('button','打开结果','secondary'); open.type = 'button'; open.addEventListener('click', () => {void openReport(item.report_id).catch(error => {byId('daily-history-status').textContent = error.message;});}); row.append(open); }
        list.append(row);
      }
      byId('daily-history-status').textContent = `共${result.total}条，第${historyPage}页。打开历史只读取已保存记录。`;
      byId('daily-history-prev').disabled = historyPage <= 1; byId('daily-history-next').disabled = historyPage * 20 >= result.total;
    } catch (error) { if (version === historyVersion) byId('daily-history-status').textContent = error.message; }
    finally { if (version === historyVersion) {button.disabled = false; button.textContent = '刷新历史'; button.setAttribute('aria-busy','false');} }
  }
  async function loadLogs() {
    if (!viewedId) return;
    const id = viewedId, version = ++logVersion, button = byId('daily-log-load'); button.disabled = true; button.setAttribute('aria-busy','true'); button.textContent = '读取中…';
    const params = new URLSearchParams({page:String(logPage),page_size:'50'});
    if (byId('daily-log-level').value) params.set('level',byId('daily-log-level').value);
    if (byId('daily-log-phase').value.trim()) params.set('phase',byId('daily-log-phase').value.trim());
    try {
      const result = await request(`/api/daily-reports/${id}/logs?${params}`); if (id !== viewedId || version !== logVersion) return;
      const descriptions = {AVAILABLE:'日志可用',EXPIRED:'超过90天留存期',LEGACY_NOT_RECORDED:'旧版本未记录日志',READ_FAILED:'日志读取失败'};
      byId('daily-log-status').textContent = `${descriptions[result.availability] || '日志状态未知'} · 共${result.total}条，第${logPage}页`;
      const list = byId('daily-log-list'); list.replaceChildren();
      for (const row of result.items || []) list.append(element('p',`${row.timestamp} ${row.level} ${row.phase}：${row.message}`,'hint'));
      byId('daily-log-prev').disabled = logPage <= 1; byId('daily-log-next').disabled = logPage * 50 >= result.total;
    } catch (error) { if (id === viewedId && version === logVersion) byId('daily-log-status').textContent = error.message; }
    finally { if (version === logVersion) {button.disabled = false; button.textContent = '读取日志'; button.setAttribute('aria-busy','false');} }
  }
  byId('daily-history-load').addEventListener('click', () => {historyPage = 1; void loadHistory();});
  for (const id of ['daily-history-brand','daily-history-start','daily-history-end']) byId(id).addEventListener('change', () => {historyPage = 1; void loadHistory();});
  byId('daily-history-prev').addEventListener('click', () => {historyPage--; void loadHistory();});
  byId('daily-history-next').addEventListener('click', () => {historyPage++; void loadHistory();});
  byId('daily-log-load').addEventListener('click', () => {logPage = 1; void loadLogs();});
  byId('daily-log-prev').addEventListener('click', () => {logPage--; void loadLogs();});
  byId('daily-log-next').addEventListener('click', () => {logPage++; void loadLogs();});
  updateDates();
  void (async () => {
    const notice = byId('daily-capability');
    try {
      const capability = await request('/api/daily-capabilities');
      for(const brand of inputBrands) brandNode(brand,'daily-confirmed-genders').value=Object.entries(capability.confirmed_genders?.[brand] || {}).map(([code,gender])=>code+'='+gender).join('\n');
      capabilities = {...capability, platform_collection:capability.platform_collection ?? (capability.report_generation && capability.contract_status !== 'PENDING')};
      notice.textContent = capability.message || '本页仅提供输入检查，尚不能生成正式日报。';
      const platform = byId('daily-trade-source').querySelector('[value="PLATFORM"]'); platform.disabled = !capabilities.platform_collection;
      if (!capabilities.platform_collection) byId('daily-trade-source').value = 'FILES';
      updateSource();
    } catch (error) { notice.classList.add('error'); notice.textContent = `能力状态未确认：${error.message} 当前不能生成正式日报。`; }
    finally { notice.setAttribute('aria-busy', 'false'); validateGeneration(); }
  })();
  void loadHistory();
  const resume = new URLSearchParams(location.search).get('report');
  if (resume) void openReport(resume).catch(error => {byId('daily-history-status').textContent = error.message;});
})();
