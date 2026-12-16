(() => {
  'use strict';
  const stages = {
    IDLE:['暂无任务','muted','在中台的 P4 复查工作台创建活动复查任务。'],
    CHECK_LOGIN:['正在检查登录'],
    LOGIN_REQUIRED:['等待登录','warn','请在先锋完成登录，系统会自动继续复查。'],
    ACTIVITY:['正在核对活动'],
    READ:['正在读取商品'],
    VERIFY:['正在核验'],
    UPLOAD:['正在回传结果'],
    COMPLETED:['复查已完成','ok','请到中台查看复查结论和差异明细。'],
    FAILED:['执行异常','error','请在中台查看本次复查记录，确认原因后再重试。'],
    CANCELLED:['已取消','muted'],
    UNCONFIRMED:['结果待确认','warn','请在中台核实原任务状态，暂时不要重复建单。']
  };
  const path = '请前往中台 → P4 复查工作台，选择对应品牌查看复查记录。';
  const byId = id => document.getElementById(id);
  const button = byId('history');
  function show(id, text, tone = '') {
    const node = byId(id);
    if (node.textContent !== text) node.textContent = text;
    if (node.dataset.tone !== tone) node.dataset.tone = tone;
  }
  function render(state) {
    const {stage, brand, activityId, read, total, deskOnline, pioneerOpen} = state ?? {};
    const [label, tone, note = ''] = Object.hasOwn(stages,stage) ? stages[stage] :
      ['状态待确认','warn','暂时无法读取任务状态，请到中台核实。'];
    show('desk', deskOnline === true ? '已连接' : deskOnline === false ? '未连接' : '待确认',
      deskOnline === true ? 'ok' : 'warn');
    show('pioneer', pioneerOpen === true ? '已打开' : pioneerOpen === false ? '未打开' : '待确认',
      pioneerOpen === true ? 'ok' : 'muted');
    const bound = stage !== 'IDLE' && ['ANF','HCO'].includes(brand) && /^P\d{1,79}$/.test(activityId);
    show('task',bound ? (brand === 'ANF' ? 'AF' : 'HCO') + ' · ' + activityId : '活动复查');
    show('stage',label,tone);
    show('note',note);
    const valid = bound && Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(read) &&
      read >= 0 && read <= total;
    byId('counts').hidden = !valid;
    if (valid) {
      show('numbers',read.toLocaleString('zh-CN') + ' / ' + total.toLocaleString('zh-CN') + ' 条');
      byId('bar').max = total;
      byId('bar').value = read;
    }
    show('history',stage === 'COMPLETED' ? '回中台查看复查报告' : '回中台查看复查记录');
  }
  button.addEventListener('click',async () => {
    button.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({kind:'show-desk'});
      show('path',result?.ok === true ? '' : path);
    } catch {
      show('path',path);
    } finally {
      button.disabled = false;
    }
  });
  let pending = false;
  async function refresh() {
    if (pending) return;
    pending = true;
    try { render(await chrome.runtime.sendMessage({kind:'status'})); }
    catch { render(); }
    finally { pending = false; }
  }
  refresh();
  const timer = setInterval(refresh,1000);
  window.addEventListener('pagehide',()=>clearInterval(timer),{once:true});
})();
