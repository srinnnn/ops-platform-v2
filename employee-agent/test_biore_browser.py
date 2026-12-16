"""Run the packaged read functions offline in isolated Chrome with synthetic responses."""
from importlib.util import find_spec
import json
from pathlib import Path

from types import SimpleNamespace
from unittest import TestCase, skipUnless
from urllib.parse import urlencode, urlsplit
import sys

import build
from review_link import validate_dispatch_link

CHROME = Path('C:/Program Files/Google/Chrome/Application/chrome.exe')


class BioreBrowser(TestCase):
    def test_dispatch_and_read_only_package(self):
        scope = dict(application_id='p4-biore-review', brand_id='f394db42f21dc0b14546113c6bad3224', task_id='a'*32)
        for fields in (scope, dict(scope, brand_id='other'), dict(scope, task_id='bad')):
            link = 'ops-p4-review://start?' + urlencode(fields)
            if fields == scope:
                self.assertEqual(validate_dispatch_link(link), scope)
            else:
                with self.assertRaises(ValueError):
                    validate_dispatch_link(link)
        files = build.p4_assets()
        self.assertEqual({key for key in files if 'biore' in key}, {'p4/biore_device.py', 'biore-reads.json'})
        self.assertEqual(set(json.loads(files['biore-reads.json'])), {'prices','sellerAccessCheck','oms'})

    @skipUnless(CHROME.is_file() and find_spec('playwright'), 'Requires local Chrome and Playwright')
    def test_merchant_and_oms_read_functions(self):
        from playwright.sync_api import sync_playwright
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'functions'))
        try:
            from p4.biore_device import browser_capture, validate_sources, SHOP, OMS_SHOP, SELLER, ORDERS
        finally:
            sys.path.pop(0)
        requested = []
        seller_header = '<span aria-label="当前店铺">'+SHOP+'</span>'
        order_header = '<span data-current-shop>'+OMS_SHOP+'</span>'
        menu = '<nav><span aria-label="当前店铺">'+SHOP+'</span>'+OMS_SHOP+'</nav>'
        def route_request(route):
            req = route.request
            url = urlsplit(req.url)
            if req.url == SELLER:
                return route.fulfill(content_type='text/html; charset=utf-8',
                                     body='<header>'+seller_header+menu+'</header><main>'+SHOP+'</main>')
            if req.url == ORDERS:
                return route.fulfill(content_type='text/html; charset=utf-8', body='<header>'+order_header+menu+"""</header>
                <main><button onclick="const r=new XMLHttpRequest();
                r.open('POST','https://api-oms4.baozun.com/oms4/sp/searchSpInfoList');
                r.setRequestHeader('token','fixture-only');">搜索</button></main>""")
            headers = {'Access-Control-Allow-Origin':req.headers.get('origin', ''),
                       'Access-Control-Allow-Headers':'content-type,token',
                       'Access-Control-Allow-Credentials':'true','Access-Control-Allow-Methods':'GET,POST'}
            if req.method == 'OPTIONS':
                return route.fulfill(status=204, headers=headers)
            requested.append((url.hostname, url.path, req.method))
            if url.hostname == 'shell.mkt.taobao.com' and url.path == '/coupon/getActivities':
                body = {'success':True, 'model':dict(curPage=1,pageSize=10,dataList=[])}
            elif url.hostname == 'shell.mkt.taobao.com' and url.path == '/oneclick/getSkuList':
                sku = dict(skuId='990001',skuTitle='synthetic',skuOriginPrice='100',actPrice='98',
                           currentCommonPredictPrice='98',currentPromotionDiscountDetails=[],extCurrentPromotionDiscountDetails=[])
                body = {'success':True,'model':dict(itemId='900001',canShow=True,skuPresent=True,promotionSkuInfos=[sku])}
            elif url.hostname == 'api-oms4.baozun.com' and url.path == '/oms4/sp/searchSpInfoList':
                body = {'isSuccess':True,'data':dict(count=0, size=20, start=0, items=[])}
            else:
                return route.abort()
            return route.fulfill(headers=headers, json=body)

        with sync_playwright() as pw:
            target = build.p4_assets()['biore-reads.json']
            browser = pw.chromium.launch(executable_path=str(CHROME), headless=True,
                                         args=['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                context = browser.new_context(service_workers='block')
                context.route('**/*', route_request)
                def collect():
                    return browser_capture(SimpleNamespace(context=context), target,
                        dict(item_ids=['900001'],phase_start='2026-01-01T00:00:00Z',phase_end='2026-01-02T00:00:00Z'),
                        lambda:None)
                valid_seller, valid_orders = seller_header, order_header
                seller_header = valid_seller.replace(SHOP, '其他店铺')
                with self.assertRaisesRegex(ValueError, 'ACTIVE_SHOP_MISMATCH'):
                    collect()
                seller_header = valid_seller * 2
                with self.assertRaisesRegex(Exception, 'AMBIGUOUS_SHOP'):
                    collect()
                seller_header, order_header = valid_seller, valid_orders.replace(OMS_SHOP, '其他店铺')
                with self.assertRaisesRegex(ValueError, 'ACTIVE_SHOP_MISMATCH'):
                    collect()
                self.assertEqual(requested, [])
                order_header = valid_orders
                seller_header += """<script>
                    const get=window.fetch;
                    window.fetch=async (...args)=>{
                        const response=await get(...args);
                        if(response.url.includes('getSkuList'))
                            document.querySelector('header span').innerText='其他店铺';
                        return response;
                    };
                </script>"""
                with self.assertRaisesRegex(ValueError, 'MERCHANT_READ_INCOMPLETE'):
                    collect()
                requested.clear()
                seller_header = valid_seller
                facts = collect()
                validate_sources(facts, {'900001'})
                self.assertNotIn('fixture-only', json.dumps(facts))
                self.assertEqual(facts['merchant'][0]['price_receipt']['payload']['skus'][0]['price'], '98')
                self.assertEqual(requested, [('shell.mkt.taobao.com','/coupon/getActivities','POST'),
                    ('shell.mkt.taobao.com','/oneclick/getSkuList','GET'),
                    ('api-oms4.baozun.com','/oms4/sp/searchSpInfoList','POST'),
                    ('api-oms4.baozun.com','/oms4/sp/searchSpInfoList','POST')])
            finally:
                browser.close()
