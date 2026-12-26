import {INNO_ORIGIN, InnoError, verifyMerchantSubject} from './inno-api.mjs';
import {collectCoupons} from './coupon-collector.mjs';
import {collectPromotion, listPromotions} from './promotion-collector.mjs';

async function run(action, payload) {
  if (action === 'ping') return {};
  const subject = verifyMerchantSubject(document);
  let result;
  switch (action) {
    case 'preflight':
      return {subject};
    case 'collectCoupons': {
      const {couponIds, taskId, standardSha256} = payload ?? {};
      result = await collectCoupons({couponIds, taskId, standardSha256});
      break;
    }
    case 'listPromotions':
      result = await listPromotions();
      break;
    case 'collectPromotion':
      result = await collectPromotion({scope: payload?.scope});
      break;
    default:
      throw new InnoError('INVALID_ACTION', '请核对工作站和插件版本。');
  }
  verifyMerchantSubject(document);
  return result;
}

if (window === window.top && location.origin === INNO_ORIGIN) {
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (!chrome.runtime.id || sender?.id !== chrome.runtime.id || sender.tab || message?.namespace !== 'rapido-review')
      return false;
    void run(message.action, message.payload).then(
      data => reply({ok: true, ...data}),
      error => reply(error instanceof InnoError
        ? {ok: false, code: error.code, message: error.message}
        : {ok: false, code: 'MERCHANT_UNAVAILABLE', message: '读取商家页面失败，请检查后台登录状态后继续原任务。'}),
    );
    return true;
  });
}
