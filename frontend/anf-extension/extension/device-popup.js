const copy = {
  switched:['中台使用人已变更','已暂停原使用人的接单和采集。请由原使用人登录中台，核实原任务后再解除登记。'],
  pollUnconfirmed: ['接单状态待确认', '设备已连接，暂时无法确认新任务。请在工作站查看原申请。'],
  taskUnconfirmed: ['任务状态待核对', '已保留原任务，请在工作站核对执行记录。切勿重复发起。'],
  pauseUnconfirmed: ['已暂停本机连接', '工作站未确认停止接单，请核实原任务和登记状态。'],
  empty: ['浏览器接单', '在中台逐单确认 BAPE 核价或 Rapido 优惠券任务。AF 和 HCO 复查无需登记设备。'],
  approving: ['等待本人确认', '请在工作站勾选同意并确认设备。确认后会自动连接。'],
  active: ['正在核实设备', '已保存登记，等待下一次连接检查。'],
  connected: ['设备已连接', '暂停连接后不再接收 BAPE 和 Rapido 任务。AF 和 HCO 任务请在中台取消。'],
  reading: ['正在核对活动商品', '请等本次核对结束，或在发起核对的页面停止后再更换登记。'],
  uncertain: ['登记结果待确认', '正在核实原申请，请勿重复登记。'],
  cleared: ['已清除本机记录', '未请求撤销服务端登记。更换使用人前，请先退出工作站、Pioneer 和商家后台账号。'],
  clearing: ['服务端已解除登记', '本机记录或商家网站权限尚未清除，请继续清除后再连接。'],
  clearFailed: ['本机记录未清除', '请检查本机存储是否可用，再重试清除。'],
  upgrade: ['设备登记需要更新', '已停止在此浏览器接收旧版任务。请到中台核实原任务，完成后解除旧登记并重新连接。'],
  paused: ['已暂停本机连接', '已停止接收 BAPE 和 Rapido 任务，仍保留设备登记。AF 和 HCO 任务不受影响。'],
  restricted: ['设备已暂停使用', '请联系管理员核实设备状态。'],
  offline: ['连接暂未确认', '原记录已保留，浏览器运行时会自动重试。请检查网络。'],
  denied: ['登记已失效或授权被拒绝', '已停止连接，无法确认服务端是否已撤销。请核实权限，再清除本机记录。'],
  revoked: ['已解除登记', '服务端已撤销登记，本机记录已清除。换人前请先退出工作站、Pioneer 和商家后台账号。'],
  revoking: ['解除结果待确认', '已暂停连接。请核实原登记，若无法确认，请在工作站检查设备列表。'],
  unavailable: ['暂时无法核实', '请重新打开扩展选项检查本机记录，勿重复登记。']
};
const labels = { clear: '清除本机记录', cancel: '放弃本次连接', connect: '登记本机接收复查任务', check: '核实状态', pause: '暂停连接', resume: '恢复连接', revoke: '解除登记' };
const actions = {
  switched: [], upgrade: ['revoke'], empty: ['connect'], approving: ['check', 'connect', 'cancel'], active: ['check', 'pause', 'revoke'],
  pauseUnconfirmed:['pause','revoke'], paused: ['resume', 'revoke'], denied: ['clear'], clearing: ['clear'], revoking: ['check'], unknown: ['view']
};
const byId = id => document.getElementById(id);
const dialog = document.querySelector('dialog');
const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '未确认';
let busy = false, mode, handle, pending, confirmation, generation=0;
function shopPause(view){
  const step=view.shopStage==='products'?'批量搜索商品':view.shopStage==='details'?'读取规格售价':null;
  if(!step)return;
  const notices={
    FORBIDDEN:'平台拒绝了这次读取。请先核实读取权限，勿反复刷新或扫码。',
    AUTH:'未能确认登录状态。请在原浏览器核对微信小店的登录信息。',
    RATE:'平台要求等待。请勿反复刷新或扫码，系统会遵守平台的等待时间。',
    SERVICE:'平台服务暂时异常。请保留原任务，等服务恢复后再核对。',
    HTTP:'平台未正常返回结果。请保留原任务，核对商家后台的提示。',
    TIMEOUT:'等待平台响应超时。请检查网络连接并保留原任务。',
    NETWORK:'未能完整收到平台响应。请检查网络连接并保留原任务。',
    FORMAT:'返回的资料格式无法识别。请保留原任务并联系管理员。',
    BUSINESS:'平台未确认查询成功。请保留原任务，核对商家后台的提示。'
  };
  const notice=Object.hasOwn(notices,view.shopIssue)?notices[view.shopIssue]:'商品资料不完整。请在原任务中核对。';
  return '微信小店'+step+'时，核价已暂停。'+notice;
}
function show(view,changed=false) {
  if (changed || mode!==undefined && (handle!==view.handle ||
      (mode!==view.mode && ['clearing','revoking','denied','upgrade'].includes(view.mode)))) {
    window.dispatchEvent(new window.Event('workstation-device-changed'));
  }
  [byId('title').textContent, byId('detail').textContent] = copy[view.state];
  const phase = (view.rituals && shopPause(view)) || (view.rituals && ({
    redeem:'正在核对本次新品核价授权。',catalog:'正在核对小程序和微信小店的商品及规格。',
    limited:'微信小店已限制请求，核价暂停。请勿反复刷新或扫码。平台允许后再打开原店商品列表，系统会核实等待时间。',
    oversized:'微信小店本次核价超出可用时限，已暂停。请联系管理员核对商品范围，不要重复提交。',
    shopIdentity:'未确认微信小店身份，核价已暂停。请核对登录店铺和登记的小店 ID，再打开原店商品列表。',
    mallAccess:'小程序商城拒绝了插件读取，核价已暂停。请联系管理员核实读取权限后重新打开商品列表。',
    access:'微信小店资料未能完整读取，核价已暂停。无需重复扫码，请联系管理员核实读取权限和商品资料后重新打开商品列表。',
    login:'请核对两个网站的插件授权，登录原店铺并保留小程序商城、微信小店商品列表页。核实后自动继续。',
    review:'正在核实中台核价报告和归档。',blocked:'商品或店铺信息不完整，请在原任务核对进度。'
  })[view.coupon]) || (view.bape && ({
    redeem:'正在确认本单授权。',catalog:'正在核对商品和规格总数。',registering:'正在登记本次全量导出。',
    login:'请用原账号登录 BAPE 智慧商城，保持商品库或销售价页面打开。核对店铺后将继续。',
    expiredIntent:'导出确认已超时，正在核实原单是否已结束。',changed:'商品、价格或规格已变动，不能确认全量结果。请核对原任务。',unconfirmed:'没有收到明确的导出回执。请核对原导出记录，切勿重复导出。',
    rejected:'原件校验未通过，已停止回传。请在原任务核对导出范围和文件。',
    exportRejected:'上次导出的商品未能完成核价。请在原任务查看原因，再决定是否重新核验。',
    submitting:'导出结果待核实，请在原任务查看，切勿重新导出。',exporting:'等待智慧商城生成全部商品原件。',
    downloading:'正在核对分卷和商品数量。',noExport:'导出前已停止，请返回原任务核实。'
  })[view.coupon]) || {
    unclaimed:'上一单已超时或已取消，中台确认本机未领取。可接收后续任务。',
    rapidoDenied:'设备仍已连接，接单权限待确认。中台开通后请点“核实状态”。',
    redeem:'正在核对本人批准的 Rapido 任务。',claim:'等待工作站确认本单。',start:'正在核实原任务范围。',
    login:'请登录原商家账号并保留优惠券列表页。核实后将自动继续本单。',
    reading:'正在读取 Rapido 优惠券，请勿操作采集页。',uncertain:'采集已中断，当前结果待核对。请查看原任务，勿重复提交。',
    upload:'正在核实原采集回执，未确认前请勿重新提交。',review:'请在工作站的原任务中逐张复核优惠券并保存意见。',
    proof:'正在核实归档与采集停止回执。',finish:'正在确认本次任务已结束。',completed:'上一单已取得完成及释放回执。'
  }[view.coupon];
  byId('login').hidden = Boolean(view.bape || view.rituals) || view.coupon!=='login' || view.state!=='connected';
  const running = view.state==='connected' && Boolean(phase);
  if(running){
    byId('title').textContent=view.rituals?'Rituals · 新品核价':view.bape?'BAPE · 价格核验':({
      unclaimed:'Rapido · 上一单未领取',rapidoDenied:'BAPE 或 Rapido 接单未获授权',login:'Rapido · 等待本人登录',review:'Rapido · 待人工复核',completed:'Rapido · 已释放店铺',
      uncertain:'Rapido · 采集待核实',proof:'Rapido · 正在核实归档',finish:'Rapido · 正在收尾'
    })[view.coupon]??'Rapido · 优惠券采集';
    const count=view.reviewed;
    byId('detail').textContent=(view.coupon==='review' && count
      ? '已复核 '+count.done+' / '+count.total+' 张。' : '')+phase;
  }
  byId('device-info').hidden = !view.name;
  byId('name').textContent = (view.name || '') + (view.deviceTail?' · 登记尾号 '+view.deviceTail:'');
  byId('device-task').hidden=!view.taskTail;
  byId('device-task').textContent=view.taskTail?'任务尾号 '+view.taskTail+(view.started?' · 本机领取于 '+time(view.started):''):'';
  byId('device-scope').textContent = !view.expires ? '等待确认' : view.scheduled ? '已同意定时连接' : '本次登录';
  byId('heartbeat').textContent = time(view.heartbeat);
  byId('expires').textContent = time(view.expires);
  if (mode === view.mode && handle === view.handle && pending === view.pending) return;
  pending = view.pending;
  handle = view.handle;
  mode = view.mode;
  byId('actions').replaceChildren(...(pending ? ['check'] : actions[mode]).map(action => {
    const button = document.createElement('button');
    button.textContent = action === 'connect' && mode === 'approving' ? '打开确认页' : labels[action] || '重新读取';
    if(mode==='pauseUnconfirmed' && action==='pause')button.textContent='重新确认停收';
    const destructive = action === 'revoke' || action === 'clear';
    if (destructive) button.className = 'danger';
    button.onclick = () => {
      if (!destructive) return update(action);
      confirmation = action;
      dialog.querySelector('h2').textContent = labels[action] + '？';
      dialog.querySelector('.danger').textContent = labels[action];
      byId('confirm').textContent = action === 'revoke'
        ? '将清除商家网站授权、停止此浏览器的连接并撤销「' + view.name + '」的登记。再次连接需要重新确认。'
        : mode === 'clearing' ? '服务端已确认解除。本次仅清除剩余的本机记录。'
          : '清除本机登记和商家网站授权，不会撤销服务端登记。';
      dialog.returnValue = 'cancel';
      dialog.showModal();
    };
    return button;
  }));
}
async function update(action) {
  if (busy || dialog.open) return;
  busy = true;
  const buttons = document.querySelectorAll('#actions button');
  if (action !== 'view') buttons.forEach(button => { button.disabled = true; });
  const current=generation;
  try {
    const response=await chrome.runtime.sendMessage({ action, handle });
    if(current===generation)show(response);
  } catch {
    if(current===generation)show({ state: 'unavailable', mode: 'unknown' });
  } finally {
    busy = false;
    buttons.forEach(button => { button.disabled = false; });
  }
}
dialog.onclose = () => { if (dialog.returnValue === 'confirm') update(confirmation); };
chrome.runtime.onMessage?.addListener((message,sender)=>{
  if(sender.id!==chrome.runtime.id || sender.tab || message?.kind!=='workstation-device-changed')return;
  generation++;
  if(dialog.open)dialog.close('cancel');
  confirmation=undefined;
  show({state:'switched',mode:'switched'},true);
  update('view');
});
update('view');
const timer = setInterval(() => { if (['approving', 'active','switched'].includes(mode)) update('view'); }, 3000);
window.addEventListener('pagehide',()=>clearInterval(timer),{once:true});
