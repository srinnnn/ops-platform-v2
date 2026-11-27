const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require(process.argv[2]);
const html = fs.readFileSync('image_naming_ui/dist/library-status.html', 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
async function check() {
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  const w = dom.window;
  w.AbortSignal.timeout = () => undefined;
  let failed = false;
  w.fetch = async () => {
    if (failed) throw new Error('test connection failure');
    return { ok: true, json: async () => ({brands:[
      {name:'正常品牌',code:'OK',state:'good',label:'检查正常',built:true,vectorOK:true,metadataIssues:0,count:2,reason:'检查通过'},
      {name:'异常品牌',code:'BAD',state:'warning',label:'存在异常',built:true,vectorOK:true,metadataIssues:1,count:1,reason:'缺少 DAM ID'},
      {name:'未建库品牌',code:'EMPTY',state:'empty',label:'尚未建库',built:false,vectorOK:null,metadataIssues:null,count:0,reason:'尚未建库'}
    ]})};
  };
  w.eval(script);
  await new Promise(setImmediate);
  assert.equal(w.document.querySelectorAll('.card.good').length,1);
  assert.equal(w.document.querySelectorAll('.card.warning').length,1);
  assert.equal(w.document.querySelectorAll('.card.empty').length,1);
  assert.match(w.document.querySelector('.card.warning .checks').textContent,/元数据检查1 张待处理/);
  assert.match(w.document.querySelector('.card.warning .reason').textContent,/缺少 DAM ID/);
  w.document.querySelector('[data-filter="warning"]').click();
  assert.equal(w.document.querySelectorAll('.card').length,1);
  failed = true;
  await w.eval('refresh()');
  assert.match(w.document.getElementById('connection').textContent,/状态获取失败/);
  assert.equal(w.document.querySelectorAll('.card.good').length,0);
  dom.window.close();
  console.log('前端通过：绿黄红状态、元数据异常原因、异常筛选、断连清除旧绿灯。');
}
check().catch(error => { console.error(error); process.exitCode = 1; });
