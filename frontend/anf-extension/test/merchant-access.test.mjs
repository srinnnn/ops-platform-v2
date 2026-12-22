import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {channels,permission,inspectCurrent,suggestChannel} from '../extension/merchant-access.mjs';

const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json',import.meta.url)));
test('仅按用户所选业务申请一个 HTTPS 站点，不给后台常驻权限',()=>{
  const expected = ['weisas-admin.baozun.com','store.weixin.qq.com','master.weimob.com','innoadmin.innourl.cn',
    'oms4.baozun.com','qn.taobao.com','myseller.taobao.com','work.taobao.com'].map(host=>'https://'+host+'/*');
  assert.deepEqual([...manifest.optional_host_permissions].sort(),expected.sort());
  assert.deepEqual([...new Set(channels.flatMap(c=>permission(c).origins))].sort(),expected);
  assert.throws(()=>permission({...channels[0],origin:'https://wrong.invalid'}));
  assert.deepEqual(manifest.optional_permissions,['scripting']);
});
const channel=channels[0];
const tab={id:12,status:'complete',url:channel.origin+'/newframe/#/commodity/price'};
function fake({allow=true,tabs=[tab],after=tabs,keep=true,result={status:'identified',identity:'合成店铺'}}={}){
  let read=0,queries=0;
  return {reads:()=>read,
    permissions:{request:async grant=>{
      assert.deepEqual(grant,{permissions:['scripting'],origins:[channel.origin+'/*']});
      return allow;
    },contains:async()=>keep},
    tabs:{query:async options=>{
      assert.deepEqual(options,{active:true,currentWindow:true});
      return queries++?after:tabs;
    }},
    scripting:{executeScript:async ({target,world,args})=>{
      read++;
      assert.deepEqual(target,{tabId:12,frameIds:[0]});
      assert.equal(world,'ISOLATED');
      assert.deepEqual(args,[channel.brand,channel.origin]);
      return [{frameId:0,result}];
    }}
  };
}
test('拒绝授权、域名相似、页面未就绪或来源不唯一时不执行脚本',async()=>{
  for(const options of [{allow:false},{tabs:[]},{tabs:[tab,tab]},{tabs:[{...tab,status:'loading'}]},
    {tabs:[{...tab,url:channel.origin+'.invalid/'}]},{tabs:[{...tab,url:'https://user@'+channel.host}]}]){
    const browser=fake(options);
    await inspectCurrent(browser,channel);
    assert.equal(browser.reads(),0);
  }
});
test('切页、跳转、收回授权都丢弃原结果，其他字段不回传',async()=>{
  for(const options of [{after:[]},{after:[{...tab,id:22}]},{after:[{...tab,url:tab.url+'?other'}]},{keep:false}]){
    assert.deepEqual(await inspectCurrent(fake(options),channel),{status:'changed'});
  }
  assert.deepEqual(await inspectCurrent(fake({result:{status:'identified',identity:'店一',other:123}}),channel),
    {status:'identified',identity:'店一'});
});

test('七品牌按已授权站点推荐业务，共用商城不猜店铺',()=>{
  for(const c of channels) {
    const active={...tab,active:true,url:c.origin+'/',title:c.brand.toUpperCase()+'旗舰店-智慧商城'};
    assert.equal(suggestChannel([active]),c);
    for(const change of [{url:undefined},{pendingUrl:c.origin},{active:false},{url:c.origin+'.invalid/'},{status:'loading'}])
      assert.equal(suggestChannel([{...active,...change}]),undefined);
  }
  for(const title of ['AAPE BAPE-智慧商城','未知-智慧商城','AAPE登录'])
    assert.equal(suggestChannel([{...tab,active:true,title}]),undefined);
});

test('微盟计数仅限同一文档，切页或撤权后不展示',async()=>{
  const c=channels.find(channel=>channel.brand==='columbia');
  for (const fault of ['none','document','revoke','navigate','malformed']) {
    let checks=0;
    const browser={
      permissions:{request:async()=>true,contains:async()=>++checks<2||fault!=='revoke'},
      tabs:{query:async()=>[{...tab,url:c.origin,id:checks && fault==='navigate'?14:12}]},
      scripting:{executeScript:async({target})=>{
        if(!checks)return [{frameId:0,documentId:'a',result:{status:'page'}}];
        assert.deepEqual(target,{tabId:12,documentIds:['a']});
        return [{frameId:0,documentId:fault==='document'?'b':'a',
          result:{status:'preview',count:fault==='malformed'?4:2,total:3,privateData:'omit'}}];
      }}
    };
    assert.deepEqual(await inspectCurrent(browser,c),fault==='none'?{status:'preview',count:2,total:3}:
      {status:fault==='malformed'?'incomplete':'changed'});
  }
});
