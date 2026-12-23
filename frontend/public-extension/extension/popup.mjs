import {checkRelease} from './sdk/index.mjs';

const byId = id => document.getElementById(id);
const messages = {
  current: '当前版本与工作台一致。',
  newer: '工作台有新版本，请到工作台下载更新。',
  older: '工作台提供的版本较早，请保留当前版本。',
  different: '同版本内容不一致，请到工作台核实安装包。',
  unknown: '暂时无法核实版本，请检查网络后重试。'
};

byId('installed').textContent = chrome.runtime.getManifest().version;
byId('open-options').onclick = async () => {
  const button = byId('open-options');
  button.disabled = true;
  byId('options-error').textContent = '';
  try {
    await chrome.runtime.openOptionsPage();
  } catch {
    byId('options-error').textContent = '未能打开。请右键点击插件图标，选择「选项」。';
  } finally {
    button.disabled = false;
  }
};

async function refresh() {
  const button = byId('check-version');
  if (button.disabled) return;
  button.disabled = true;
  const status = byId('portal');
  status.textContent = '正在核实';
  status.dataset.tone = 'neutral';
  byId('release-state').textContent = '正在核对版本…';
  const result = await checkRelease();
  // The release manifest confirms only the download service, never a device heartbeat.
  status.textContent = result === 'unknown' ? '待核实' : '可访问';
  status.dataset.tone = result === 'unknown' ? 'warn' : 'ok';
  byId('release-state').textContent = messages[result];
  button.disabled = false;
}
byId('check-version').onclick = refresh;
void refresh();
