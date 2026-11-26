const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require(process.argv[2]);
const html = fs.readFileSync('image_naming_ui/dist/index.html', 'utf8');
const script = fs.readFileSync('image_naming_ui/dist/admin.js', 'utf8');
function page(path) {
  const dom = new JSDOM(html, { url: 'http://localhost:18766' + path, runScripts: 'outside-only' });
  dom.window.eval(script);
  dom.window.initializeWorkbenchPage();
  return dom;
}
function tabs(dom) {
  return [...dom.window.document.querySelectorAll('.tab-item')].filter(b => !b.hidden).map(b => b.dataset.tab);
}
const user = page('/');
assert.deepEqual(tabs(user), ['text-search', 'image-search', 'huopan', 'collage', 'wireframe']);
assert.equal(user.window.document.getElementById('tab-text-search').hidden, false);
user.window.document.querySelector('[data-tab="workbench"]').click();
assert.equal(user.window.document.getElementById('tab-workbench').hidden, true);
const admin = page('/admin/?brand=GELUNBIYA');
assert.deepEqual(tabs(admin), ['workbench', 'dam']);
assert.equal(admin.window.document.getElementById('catalog-panel').nextElementSibling.id, 'admin-huopan-panel');
assert.equal(admin.window.document.getElementById('admin-huopan-panel').parentElement.id, 'tab-workbench');
assert.equal(user.window.document.getElementById('huopan-title').closest('main').id, 'tab-huopan');
assert.equal(admin.window.document.getElementById('tab-workbench').hidden, false);
assert.equal(admin.window.document.getElementById('workbench-page-switch'), null);
assert.equal(admin.window.document.querySelector('.topbar'), null);
assert.ok(user.window.document.querySelector('.topbar'));
admin.window.document.querySelector('[data-tab="dam"]').click();
assert.equal(admin.window.document.getElementById('tab-dam').hidden, false);
assert.equal(admin.window.document.getElementById('tab-workbench').hidden, true);
admin.window.document.querySelector('[data-tab="workbench"]').click();
assert.equal(admin.window.document.getElementById('tab-dam').hidden, true);
assert.equal(admin.window.document.getElementById('tab-workbench').hidden, false);
admin.window.document.querySelector('[data-tab="dam"]').click();
assert.equal(admin.window.document.getElementById('tab-huopan').hidden, true);
admin.window.document.querySelector('[data-tab="collage"]').click();
assert.equal(admin.window.document.getElementById('tab-collage').hidden, true);
user.window.close(); admin.window.close();
console.log('普通入口、管理入口、品牌参数和页面切换检查通过');
