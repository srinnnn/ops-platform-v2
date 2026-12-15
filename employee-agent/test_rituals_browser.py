"""Isolated Chrome integration. All merchant responses and the native side are synthetic."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, skipUnless
from urllib.parse import urlsplit
import importlib.util

import build

CHROME = Path('C:/Program Files/Google/Chrome/Application/chrome.exe')


def merchant_data(request):
    url = urlsplit(request.url)
    if url.hostname == 'weisas-admin.baozun.com':
        data = {'id':123, 'name':'Synthetic', 'status':1}
        if url.path != '/api/admin/v1/store/detail':
            row = ({'id':1,'code':'item','status':3,'skuIdList':[2]}
                   if url.path == '/api/admin/v1/item/list' else
                   {'itemId':1,'itemCode':'item','itemName':'synthetic mini','skuId':2,'skuCode':'000001',
                    'skuStatus':1,'storeSalePrice':'10.00'})
            data = {'paginator':{'page':1,'totalCount':1,'totalPages':1},'list':[row]}
        return {'statusCode':'100010','data':data}
    if url.path.endswith('getShopSwitchList'):
        return {'code':0, 'list':[{'appid':'wx'+'a'*16, 'nickname':'Synthetic'}]}
    if url.path.endswith('scanProductPreview'):
        return {'ret':0,'success':True, 'totalNum':1,'productList':[{
            'productId':1,'title':'synthetic wechat','status':5,'skuIdList':{'skuIds':[2,3]},
            'skuList':[{'skuId':i,'skuSnapId':'snap'+str(i),'price':i*500} for i in (2,3)]}]}
    if url.path.endswith('getProductSkusPreview'):
        return {'code':0,'skus':[{
            'skuKey':{'productKey':{'productId':1},'skuId':i,'skuSnapId':'snap'+str(i)},'status':5,
            'productSkuInfo':{'skuCode':'000001' if i == 2 else '999999','salePrice':i*500}
        } for i in (2,3)]}
    raise AssertionError('Unapproved API')


@skipUnless(CHROME.is_file() and importlib.util.find_spec('playwright'), 'Requires Chrome and Playwright')
class RitualsChrome(TestCase):
    def test_isolated_dual_channel_field_selection(self):
        from playwright.sync_api import sync_playwright
        with TemporaryDirectory() as root, sync_playwright() as playwright:
            root = Path(root)
            for path, data in build.p4_assets().items():
                if path.startswith('collectors/rituals/'):
                    target = root/path
                    target.parent.mkdir(parents=True,exist_ok=True)
                    target.write_bytes(data)
            context = playwright.chromium.launch_persistent_context(str(root/'chrome'),
                executable_path=str(CHROME), headless=True, ignore_default_args=['--disable-extensions'],
                args=['--enable-unsafe-extension-debugging','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                self.verify_channels(context,root)
            finally:
                context.close()

    def verify_channels(self, context, root):
        switched = False
        fail_catalogue = False
        def handle(route):
            request = route.request
            if urlsplit(request.url).hostname not in ('weisas-admin.baozun.com','store.weixin.qq.com'):
                return route.abort()
            if request.resource_type == 'document':
                return route.fulfill(content_type='text/html',body='<!doctype html><title>Synthetic</title>')
            if request.resource_type == 'fetch':
                if fail_catalogue and request.url.endswith('/item/list'):
                    return route.fulfill(status=500,body='synthetic failure')
                payload = merchant_data(request)
                if not switched and request.url.endswith('/store/detail'):
                    payload['data']['id'] = 321
                return route.fulfill(json=payload)
            return route.abort()

        context.route('https://**/*',handle)
        context.add_init_script("""if (location.hostname === 'weisas-admin.baozun.com') {
          localStorage.setItem('QXV0aG9yaXphdGlvbg==', btoa(JSON.stringify('Bearer '+'x'.repeat(48))));
        } else if (location.hostname === 'store.weixin.qq.com') {
          document.cookie='biz_magic=synthetic-session';
        }""")
        session = context.browser.new_browser_cdp_session()
        extension = session.send('Extensions.loadUnpacked',{'path':str(root/'collectors/rituals')})
        self.assertEqual(extension['id'],'ildgkmkodjdgdbpgnkhnkebmiofncgnm')
        page = context.new_page()
        page.goto('chrome-extension://'+extension['id']+'/collector.html')
        self.assertIn('请从中台',page.locator('#status').inner_text())
        page.evaluate("""async () => {
          const {start}=await import('./collector.mjs');
          const task={task_id:'a'.repeat(32),standard_sha256:'b'.repeat(64),codes:['000001'],
            channel_shops:{mini_program:'123',wechat_shop:'wx'+'a'.repeat(16)}};
          window.begin = () => {
            window.values = [];
            window.collection = start(task.task_id,async (task_id,op,packet)=>{
            if(op==='collector_context') return task;
            window.values.push({op,packet});
            if(op==='collector_plan') return {
              mini_program:{captured_at:packet.captures[0].captured_at,rows:[[0,0,0]]},
              wechat_shop:{captured_at:packet.captures[1].captured_at,details:[[0,0]],
                before:[[0,0,0,0,0]],after:[[0,0,0,0,0]]}};
            return {task_id,received:true};
            });
          };
          window.begin();
        }""")
        # Chrome may start extension-created tabs before Playwright interception.
        # DNS is blocked above. Complete login by returning to each mocked shop.
        page.locator('#retry').wait_for(timeout=15000)
        opened = context.pages[-2:]
        self.assertNotIn(page, opened)
        for tab, url in zip(opened, ('https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary',
                                     'https://store.weixin.qq.com/shop/goods/list')):
            tab.goto(url)
        page.locator('#status').filter(has_text='店铺与任务不符').wait_for(timeout=15000)
        self.assertEqual(page.evaluate('window.values'),[])
        switched = True
        page.locator('#status').filter(has_text='两个渠道的资料已回传').wait_for(timeout=20000)
        packets = page.evaluate('window.values')
        self.assertEqual([r['op'] for r in packets],['collector_plan','collector_capture','collector_finish'])
        self.assertNotIn('Bearer',json.dumps(packets))
        self.assertNotIn('synthetic-session',json.dumps(packets))
        index, captures = (p['packet']['captures'] for p in packets[:2])
        self.assertEqual([r['captured_at'] for r in index],[r['captured_at'] for r in captures])
        self.assertIsNone(index[0]['queries'][0]['pages'][0]['rows'][0]['store_sale_price'])
        self.assertEqual(captures[0]['queries'][0]['pages'][0]['rows'][0]['store_sale_price'],'10.00')
        self.assertEqual([r['detail_price'] for r in captures[1]['details'][0]['rows']],[1000,None])
        for key in ('before','after'):
            self.assertIsNone(index[1][key][0]['rows'][0]['name'])
            product = captures[1][key][0]['rows'][0]
            self.assertEqual(product['name'],'synthetic wechat')
            self.assertEqual([r['list_price'] for r in product['quotes']],[1000,None])

        # Closing a merchant tab must signal the device even during login.
        page.evaluate('window.begin()')
        page.locator('#retry').wait_for(timeout=15000)
        context.pages[-1].close()
        page.locator('#status').filter(has_text='采集已中断').wait_for(timeout=5000)
        self.assertEqual(page.evaluate('window.values.map(row=>row.op)'),['collector_abort'])
        page.evaluate('window.collection')

        # A server-side catalogue failure must not keep the operator waiting.
        fail_catalogue = True
        page.evaluate('window.begin()')
        page.locator('#retry').wait_for(timeout=15000)
        for tab, url in zip(context.pages[-2:], ('https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary',
                                               'https://store.weixin.qq.com/shop/goods/list')):
            tab.goto(url)
        page.locator('#status').filter(has_text='采集已中断').wait_for(timeout=15000)
        self.assertEqual(page.evaluate('window.values.map(row=>row.op)'),['collector_abort'])
