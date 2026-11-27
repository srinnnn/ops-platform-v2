import {captureWechat,incompleteWechat} from './wechat_capture';
import {captureWechatBatch} from './wechat_api';
import {progressReporter} from './collection_progress';

chrome.runtime.onMessage.addListener((message, _sender, send) => {
  if(message?.type==='RITUALS_CAPTURE_BATCH'){
    void captureWechatBatch(message.codes,progressReporter(message.progressToken)).then(send);return true;
  }
  if (message?.type !== 'RITUALS_CAPTURE_READ_ONLY') return;
  try { send(captureWechat(document,location.href)); } catch { const result=incompleteWechat(location.href);result.limitations.push('页面结构不兼容，读取失败');send(result); }
});

