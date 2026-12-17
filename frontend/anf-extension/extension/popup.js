(() => {
  'use strict';
  const stages = {
    IDLE:['暂无任务','muted','在中台 P4 复查工作台创建任务，执行设备选择浏览器插件。'],
    CHECK_LOGIN:['正在检查登录'],
    LOGIN_REQUIRED:['等待登录','warn','请在 Pioneer 完成登录，系统会自动继续复查。'],
    ACTIVITY:['正在核对活动'],
    READ:['正在读取商品'],
    VERIFY:['正在核验'],
    UPLOAD:['正在回传结果'],
    COMPLETED:['结果已回传','muted','请在中台查看商品差异和待确认的优惠规则。'],
    FAILED:['执行异常','error','请在中台查看原任务的异常原因和恢复方式。'],
    CANCELLED:['已取消','muted'],
    UNCONFIRMED:['结果待确认','warn','请在中台核实原任务状态，暂时不要重复建单。']
  };
  const path = '请前往中台 → 执行记录，选择对应品牌查看任务。';
  const byId = id => document.getElementById(id);
  const button = byId('history');
  function show(id, text, tone = '') {
    const node = byId(id);
    if (node.textContent !== text) node.textContent = text;
    if (node.dataset.tone !== tone) node.dataset.tone = tone;
  }
  function render(state) {
    const {stage, brand, activityId, read, total, peers, deskOnline, pioneerOpen} = state ?? {};
    const [label, tone, note = ''] = Object.hasOwn(stages,stage) ? stages[stage] :
      ['状态待确认','warn','暂时无法读取任务状态，请到中台核实。'];
    show('desk', deskOnline === true ? '可访问' : deskOnline === false ? '未连接' : '待确认',
      deskOnline === true ? 'ok' : 'warn');
    const identified = ['ACTIVITY','READ','VERIFY','UPLOAD'].includes(stage);
    const login = stage === 'LOGIN_REQUIRED' ? '等待登录' : stage === 'CHECK_LOGIN' ? '正在检查登录' :
      identified ? '本次登录已核实' : '登录待核实';
    show('pioneer', pioneerOpen === true ? '已打开 · '+login : pioneerOpen === false ? '未打开' : '待确认',
      pioneerOpen === false || stage === 'LOGIN_REQUIRED' ? 'warn' : '');
    show('connection',deskOnline === false ? '请打开已登录的中台工作台。若页面已打开，请刷新后再查看。' :
      pioneerOpen === false ? '复查 AF 或 HCO 时，请在当前浏览器打开并登录 Pioneer。' : '');
    const bound = stage !== 'IDLE' && ['ANF','HCO'].includes(brand) && /^P\d{1,79}$/.test(activityId);
    show('task',bound ? (brand === 'ANF' ? 'AF' : 'HCO') + ' · ' + activityId : 'AF 和 HCO 活动复查');
    show('stage',label,tone);
    show('note',note);
    const valid = bound && Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(read) &&
      read >= 0 && read <= total;
    byId('counts').hidden = !valid;
    if (valid) {
      show('numbers',read.toLocaleString('zh-CN') + ' / ' + total.toLocaleString('zh-CN') + ' 条');
      byId('bar').max = total;
      byId('bar').value = read;
    } else {
      show('numbers','');
      byId('bar').removeAttribute('value');
      byId('bar').removeAttribute('max');
    }
    const returned = stage === 'COMPLETED';
    const captured = ['VERIFY','UPLOAD'].includes(stage) || returned;
    byId('checks').hidden = !bound || !(identified || returned || ['CHECK_LOGIN','LOGIN_REQUIRED'].includes(stage));
    show('scope',identified || returned ? '已核实' : '待核实');
    show('overlaps', captured ? (Number.isSafeInteger(peers) && peers >= 0 ? '已读取 '+peers+' 项' : '已读取') :
      stage === 'READ' ? '核对中' : '待核对');
    show('comparison',returned ? '请查看中台结论' : stage === 'UPLOAD' ? '等待中台确认' : '等待数据回传');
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
  let pending;
  async function refresh() {
    if (pending) return;
    const request = pending = {};
    let response;
    try { response = await chrome.runtime.sendMessage({kind:'status'}); }
    catch { /* Render the unconfirmed state. */ }
    if (pending !== request) return;
    pending = undefined;
    render(response);
  }
  window.addEventListener('workstation-device-changed',()=>{
    pending = undefined;
    render({stage:'IDLE'});
    show('path','');
    refresh();
  });
  refresh();
  const timer = setInterval(refresh,1000);
  window.addEventListener('pagehide',()=>clearInterval(timer),{once:true});
})();
