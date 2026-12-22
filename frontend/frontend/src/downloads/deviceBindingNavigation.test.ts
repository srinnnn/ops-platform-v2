import {afterEach,expect,it} from 'vitest';
import {clearResumedDeviceBinding,deviceBindingRequest,pendingDeviceBindingLogin,rememberDeviceBindingLogin} from './deviceBindingNavigation';
const challenge='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',query='?'+new URLSearchParams({device_challenge:challenge,device_name:'我的电脑'});
afterEach(()=>sessionStorage.clear());
it('UAC跳回根页面后只恢复同源公开挑战，不保存证明、不自动批准，抵达后消费',()=>{
 rememberDeviceBindingLogin('/downloads',query);
 expect(pendingDeviceBindingLogin()).toBe('/downloads'+query);
 expect(sessionStorage.getItem('ops-device-login-request')).toBe(JSON.stringify({challenge,deviceName:'我的电脑'}));
 clearResumedDeviceBinding('/workspace','');expect(pendingDeviceBindingLogin()).toBe('/downloads'+query);
 clearResumedDeviceBinding('/downloads',query);expect(pendingDeviceBindingLogin()).toBeNull();
});
it.each([['/downloads',query+'&next=https://evil.invalid',''],['/downloads',query+'&device_name=other',''],['/downloads',query,'#external'],['https://evil.invalid/downloads',query,''],['/downloads','?device_challenge=bad&device_name=电脑',''],['/workspace',query,'']])('非法或外部返回地址不保存', (pathname,search,hash)=>{
 expect(deviceBindingRequest(pathname,search,hash)).toBeNull();rememberDeviceBindingLogin(pathname,search,hash);expect(pendingDeviceBindingLogin()).toBeNull();
});
it.each(['{"challenge":"bad","deviceName":"x"}','{"challenge":123,"deviceName":"x"}','{"challenge":"'+challenge+'","deviceName":"电脑","next":"https://evil.invalid"}','not-json'])('损坏的保存记录不得导航',raw=>{
 sessionStorage.setItem('ops-device-login-request',raw);expect(pendingDeviceBindingLogin()).toBeNull();
});

it('扩展连接登录跳转仅保留公开参数，不把支持定时当成用户授权',()=>{
 const chrome=query+'&scheduled_reviews=1&client=chrome';
 rememberDeviceBindingLogin('/downloads',chrome);
 expect(pendingDeviceBindingLogin()).toBe('/downloads'+chrome);
 clearResumedDeviceBinding('/downloads',query);
 expect(pendingDeviceBindingLogin()).toBe('/downloads'+chrome);
 clearResumedDeviceBinding('/downloads',chrome);
 expect(pendingDeviceBindingLogin()).toBeNull();
});
it.each(['client=chrome','scheduled_reviews=1','scheduled_reviews=0','scheduled_reviews=1&client=x','scheduled_reviews=1&client=chrome&client=chrome','scheduled_reviews=1&scheduled_reviews=1'])('拒绝不完整、重复或未知的扩展参数 %s',tail=>{
 expect(deviceBindingRequest('/downloads',query+'&'+tail)).toBeNull();
});
