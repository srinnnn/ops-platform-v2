"""Exercise the packaged collector and dispatch validation on synthetic data only."""
from pathlib import Path
from urllib.parse import urlencode
import os
import subprocess
import sys

import pytest

import build

CHROME = Path("C:/Program Files/Google/Chrome/Application/chrome.exe")
SCOPE = dict(brand_id="c"*32, application_id="p4-nespresso-price-review", task_id="a"*32)


def test_browser_timeout_reaches_controlled_stop(monkeypatch):
    from playwright.sync_api import TimeoutError as BrowserTimeout
    from types import SimpleNamespace
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "functions"))
    from p4.nespresso_device import browse

    def timeout():
        raise BrowserTimeout("synthetic timeout")

    with pytest.raises(ValueError, match="NESPRESSO_BROWSER_UNAVAILABLE"):
        browse(SimpleNamespace(start=timeout), None, {}, lambda: None)


def test_packaged_collector_requires_scoped_managed_grant(tmp_path):
    assets = build.p4_assets()
    assert "p4/nespresso_device.py" in assets
    assert not any(name.startswith("collectors/nespresso/") and name.endswith(".html") for name in assets)
    for name, data in assets.items():
        if "nespresso" in name:
            assert not any(k in name for k in ("excel", "workbook", "review.mjs", "engine", "app.js"))
            assert b"review_nespresso" not in data
        if name.startswith("p4/"):
            path = tmp_path / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
    proof = """
from review_link import validate_dispatch_link
from p4.portable_review import parse_start_url, start_portable_review
import sys
for validate in (validate_dispatch_link, parse_start_url):
    try: scope=validate(sys.argv[1])
    except ValueError:
        assert sys.argv[2] == 'reject'
    else:
        assert sys.argv[2] == 'accept'
        try: start_portable_review(scope, 'https://test.invalid', None, '', '', None)
        except ValueError as exc: assert str(exc) == 'NESPRESSO_MANAGED_DEVICE_REQUIRED'
        else: raise AssertionError()
"""
    env = {k:v for k,v in os.environ.items() if not k.startswith("OPS_P4_NESPRESSO_")}
    env["PYTHONPATH"] = str(build.ROOT)
    configured = dict(env, OPS_P4_NESPRESSO_BRAND_ID=SCOPE["brand_id"], OPS_P4_NESPRESSO_SHOP_ID="900001")
    for config, changes, expected in [(env, {}, "reject"), (configured, {}, "accept"),
                                      (configured, {"brand_id":"d"*32}, "reject"),
                                      (configured, {"task_id":"old"}, "reject")]:
        url = "ops-p4-review://start?" + urlencode({**SCOPE, **changes})
        subprocess.run([sys.executable, "-B", "-c", proof, url, expected], cwd=tmp_path,
                       env=config, timeout=20, check=True)


@pytest.mark.skipif(not CHROME.is_file(), reason="requires installed Chrome")
def test_private_chrome_collects_only_selected_fields_and_checks_shop(tmp_path):
    from playwright.sync_api import sync_playwright
    for name, raw in build.p4_assets().items():
        if name.startswith("collectors/nespresso/"):
            dest = tmp_path / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(raw)
    # A test-only page exercises DOM helpers against synthetic merchant markup.
    (tmp_path/"collectors/nespresso/fixture.html").write_text('<script type="module" src="collector.mjs"></script>')
    with sync_playwright() as playwright:
        context = playwright.chromium.launch_persistent_context(str(tmp_path/"chrome"), executable_path=str(CHROME),
            headless=True, ignore_default_args=["--disable-extensions"], args=["--enable-unsafe-extension-debugging",
            "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"])
        try:
            def handle(route):
                if route.request.url == "https://work.taobao.com/":
                    return route.fulfill(content_type="text/html", body='<header data-shop-id="900001">Fixture</header>')
                return route.abort()
            context.route("https://**/*", handle)
            context.route("http://**/*", lambda route:route.abort())
            cdp = context.browser.new_browser_cdp_session()
            identity = cdp.send("Extensions.loadUnpacked", {"path":str(tmp_path/"collectors/nespresso")})["id"]
            cdp.detach()
            for shop, list_shop, expected in (("900001","900001","COMPLETE"), ("900002","900002","FAILED"), ("900001","900002","FAILED")):
                page = context.new_page()
                page.goto("chrome-extension://" + identity + "/fixture.html")
                # Use the packaged bridge, page identity reader, job loop and output allowlist.
                # Replace the merchant flow only. No real navigation or live shop.
                page.evaluate("""async ([shop,listShop]) => {
                  const {TaobaoAdapter,isLiveEntry} = await import('./taobao-adapter.mjs');
                  const {isWriteRequest} = await import('./read-guard.mjs');
                  const {readPriceTable} = await import('./dom-reader.mjs');
                  const table=document.createElement('table');
                  table.innerHTML='<tr><th>规格</th><th>闪降活动价</th></tr>'+
                    '<tr data-row-key="1"><td>规格A</td><td>12.30</td></tr>'+
                    '<tr data-row-key="2"><td>规格B</td></tr>';
                  document.body.append(table);
                  const frame={evaluate: fn => fn()};
                  const adapter=new TaobaoAdapter({}, {}, () => {});
                  const partial=readPriceTable();
                  if(!partial.incomplete || partial.expectedCount!==2 || partial.rows.length!==1) throw Error();
                  let stopped=false;
                  try { await adapter.readAllSpecs(frame); } catch(e) {stopped=e.message.includes('不完整');}
                  if(!stopped) throw Error('漏采第二种规格');
                  table.rows[2].insertCell().textContent='10.00';
                  const full=await adapter.readAllSpecs(frame);
                  if(full.expectedCount!==2 || full.rows.length!==2 || full.incomplete) throw Error();
                  table.setAttribute('aria-rowcount','4');
                  stopped=false;
                  try { await adapter.readAllSpecs(frame); } catch(e) {stopped=e.message.includes('不完整');}
                  if(!stopped) throw Error('行数不一致');
                  table.remove();
                  const {knownJuRows} = await import('./network-reader.mjs');
                  const detail = {endpoint:'https://mk.ju.taobao.com/play3/query/record_detail.do',
                    ju:{itemId:'100',marketingId:'200',skus:[{skuId:'1',desc:'规格'}],
                    applied:[{skuId:'1',price:'12.30'}]}};
                  if(knownJuRows(detail,'100','201') || knownJuRows(detail,'101','200') ||
                      knownJuRows(detail,'100','200')[0].price !== '12.30') throw Error();
                  if (!isLiveEntry({activityText:'淘宝直播'}) || isLiveEntry({activityText:'其他'}) ||
                      !isWriteRequest('https://mk.ju.taobao.com/play3/apply/action.do') ||
                      !isWriteRequest('https://sale.taobao.com/save.json')) throw Error();
                  Object.assign(TaobaoAdapter.prototype, {
                    ensureList: async () => ({evaluate:async () => listShop}),
                    selectStatus: async function(_, state) {
                      if(state !== '活动中' || this.dateRange.start !== '2026-12-01') throw Error();
                    },
                    pageData:async () => ({entries:[{key:'100:200',productId:'100',marketingId:'200',activity:'测试'}]}),
                    collectEntry:async (_,entry,status) => ({meta:{...entry,status},expectedCount:1,expectedIds:['1'],rows:[{
                      spec:'合成规格',price:'12.30',skuId:'1',result:'PASS',irrelevant:'never-copy'}]}),
                    nextPage:async () => false
                  });
                  window.startCollection({statuses:['活动中'],start_date:'2026-12-01',end_date:'2026-12-02',shop_id:shop});
                }""", [shop, list_shop])
                for _ in range(60):
                    if page.evaluate("window.collectionState") != "RUNNING":
                        break
                    page.wait_for_timeout(200)
                assert page.evaluate("window.collectionState") == expected
                if expected == "COMPLETE":
                    facts = page.evaluate("window.capture")
                    assert facts["shop_id"] == facts["shop_after"] == shop
                    assert facts["coverage"] == [dict(productId="100", marketingId="200", expectedCount=1, expectedIds=["1"])]
                    assert facts["completedStatuses"] == ["活动中"]
                    assert facts["records"][0]["price"] == "12.30"
                    assert not {"result", "irrelevant"} & facts["records"][0].keys()
                else:
                    assert page.evaluate("window.capture") is None
                page.close()
        finally:
            context.close()
