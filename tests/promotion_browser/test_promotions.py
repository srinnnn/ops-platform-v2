"""Opt in with RUN_BAPE_PROMOTION_BROWSER=1 and run unittest discovery here.

Requires a current Portal dist, the packaged Chrome extension, installed Chrome
with Playwright, Functions dependencies and a locally cached Go toolchain/modules.
No running services or browser profiles are used. HTTPS requests are intercepted
in memory. Only the isolated execution tests add a test host to the manifest.
Set BAPE_EMPTY_TEMPLATES to the local folder of reviewed blank workbooks to
exercise those layouts instead of the synthetic ones for all three scenarios.
"""

import asyncio
from base64 import b64encode
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PORTAL = ROOT / "frontend/frontend"
DIST = (PORTAL / "dist").resolve()
DESK = "https://rscsiyu-sit.baozun.com"
SHOP = "https://bape-merchant.test"
MERCHANT = "https://weisas-admin.baozun.com"
LIBRARY = MERCHANT + "/newframe/#/commodity/commoditylibrary"
LIBRARY_HTML = """<!DOCTYPE html><meta charset="utf-8"><title>本地 BAPE 模拟页面</title>
<header>Bape商城 智慧商城</header>
<div role="tab" id="selling" aria-selected="true">销售中商品</div>
<div role="tab" id="stock" aria-selected="false">仓库中商品</div>
<input id="code"><button id="go">查询</button><script>
fetch('/api/admin/v1/store/detail')
let statusId = '2'
function setTab(k) {
  statusId = k
  selling.setAttribute('aria-selected', String(k === '2'))
  stock.setAttribute('aria-selected', String(k === '1'))
}
selling.onclick = () => setTab('2')
stock.onclick = () => setTab('1')
go.onclick = () => fetch('/api/admin/v1/item/list', {
  method: 'POST', body: JSON.stringify({page: 1, pageSize: 10, code: code.value, listStatus: statusId})
})
</script>"""
APP = "p3-bape-promotion-config"
ENABLED = os.getenv("RUN_BAPE_PROMOTION_BROWSER") == "1"


def unpack_extension(target, *, isolated):
    download = (PORTAL / "src/downloads/EmployeeClientDownload.tsx").read_text("utf-8")
    name, = re.findall(r'href="/assets/anf-review/(Workspace-SIT-[\d.]+-[a-f0-9]{12}\.zip)"', download)
    package = PORTAL / "public/assets/anf-review" / name
    digest = hashlib.sha256(package.read_bytes()).hexdigest()
    if digest not in download or not name.endswith(digest[:12] + ".zip"):
        raise AssertionError("Chrome package does not match the Portal download")
    target.mkdir()
    with ZipFile(package) as archive:
        for entry in archive.infolist():
            if Path(entry.filename).name != entry.filename:
                raise AssertionError("Expected a flat Chrome package")
            with (target / entry.filename).open("xb") as out:
                out.write(archive.read(entry))
    manifest = target / "manifest.json"
    data = json.loads(manifest.read_text("utf-8"))
    if "bape-merchant.test" in json.dumps(data):
        raise AssertionError("The published manifest must not grant access to the test shop")
    if isolated:
        data["host_permissions"].append(SHOP + "/*")
        manifest.write_text(json.dumps(data), "utf-8")


def stop_chrome(process):
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


async def release_context(pw, profile, cleanup, async_cleanup):
    # Chrome must preserve real background-tab visibility for the dedicated reader.
    chrome = shutil.which("google-chrome") or shutil.which("chrome")
    if not chrome:
        chrome = Path(os.environ.get("PROGRAMFILES", "C:/Program Files")) / "Google/Chrome/Application/chrome.exe"
    process = subprocess.Popen([
        chrome, f"--user-data-dir={profile}", "--remote-debugging-port=0", "--headless=new",
        "--no-first-run", "--no-default-browser-check", "--no-proxy-server",
        "--disable-background-networking", "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND",
        "--enable-unsafe-extension-debugging", "--window-size=1440,960", "about:blank",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    cleanup(stop_chrome, process)
    port_file = profile / "DevToolsActivePort"
    deadline = time.monotonic() + 15
    while process.poll() is None and time.monotonic() < deadline:
        if port_file.exists() and port_file.stat().st_size:
            port = int(port_file.read_text("ascii").splitlines()[0])
            break
        await asyncio.sleep(0.05)
    else:
        raise RuntimeError("Chrome fixture failed to start")
    browser = await pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}", no_defaults=True)
    session = await browser.new_browser_cdp_session()
    async_cleanup(session.send, "Browser.close")
    context = browser.contexts[0]

    async def disable_focus(page):
        tab = await context.new_cdp_session(page)
        await tab.send("Emulation.setFocusEmulationEnabled", {"enabled": False})

    async def document(event):
        await session.send("Fetch.fulfillRequest", {
            "requestId": event["requestId"], "responseCode": 200,
            "responseHeaders": [{"name": "Content-Type", "value": "text/html;charset=utf-8"}],
            "body": b64encode(LIBRARY_HTML.encode()).decode(),
        })

    # The extension's new tab can start navigating before the page-level routes attach.
    session.on("Fetch.requestPaused", document)
    await session.send("Fetch.enable", {"patterns": [
        {"urlPattern": MERCHANT + "/newframe/*", "resourceType": "Document"},
    ]})
    context.on("page", disable_focus)
    return context, session


def stop_core(process):
    process.stdin.close()
    try:
        code = process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        raise
    if code:
        raise AssertionError(f"Core fixture exited with code {code}")


def start_core(tmp, proof, cleanup):
    backend = ROOT / "backend"
    overlay = tmp / "overlay.json"
    mount = backend / "internal/core/promotion_browser_loopback_test.go"
    overlay.write_text(json.dumps({"Replace": {str(mount): str(HERE / "core_test.go")}}), "utf-8")
    binary = tmp / ("core.test.exe" if os.name == "nt" else "core.test")
    subprocess.run(
        ["go", "test", "-c", "-mod=readonly", "-overlay", str(overlay), "-o", str(binary), "./internal/core"],
        cwd=backend, check=True, timeout=180,
        env=dict(os.environ, GOPROXY="off", GONOPROXY="none", GOVCS="*:off", GOFLAGS=""),
    )
    ready = tmp / "core.url"
    process = subprocess.Popen(
        [str(binary), "-test.run=^TestPromotionBrowserLoopback$", "-test.timeout=5m"],
        cwd=tmp, stdin=subprocess.PIPE,
        env=dict(os.environ, PROMOTION_TEST_URL=str(ready), PROMOTION_TEST_PROOF=proof),
    )
    cleanup(stop_core, process)
    deadline = time.monotonic() + 20
    while process.poll() is None and time.monotonic() < deadline:
        if ready.exists() and ready.stat().st_size:
            origin = ready.read_text("ascii")
            if not re.fullmatch(r"http://127\.0\.0\.1:\d+", origin):
                raise AssertionError("Refusing non-loopback Core origin")
            return origin
        time.sleep(0.05)
    raise RuntimeError("Core fixture failed to start")


@unittest.skipUnless(ENABLED, "requires RUN_BAPE_PROMOTION_BROWSER=1")
class PromotionBrowser(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        if not (DIST / "index.html").is_file():
            raise RuntimeError("Build frontend/frontend before running the browser tests")
        functions = str(ROOT / "functions")
        sys.path.insert(0, functions)
        cls.addClassCleanup(sys.path.remove, functions)
        folder = tempfile.TemporaryDirectory(prefix="promotion-browser-")
        cls.addClassCleanup(folder.cleanup)
        cls.tmp = Path(folder.name)
        cls.proof = secrets.token_urlsafe(32)
        cls.core = start_core(cls.tmp, cls.proof, cls.addClassCleanup)

    async def setup_workspace(self, *, isolated):
        import httpx
        from playwright.async_api import async_playwright
        from p3.api import BAPE_BRAND, CoreEmployeeAuthorizer
        from p3.asgi import create_asgi_application
        from p3.coupon_tasks import CouponTasks
        from p3.workbook_tests.isolated_merchant import load_merchant_templates
        from p4.promotion_review import review_promotion
        from platform_task_workspace import TaskWorkspaceClient

        self.brand = BAPE_BRAND
        self.events = []
        self.reviews = []

        def review(expected, actual):
            differences = review_promotion(expected, actual)
            self.reviews.append((expected["kind"], actual["batch_id"], differences))
            return differences

        client = httpx.Client(base_url=self.core + "/api/core/v1/", trust_env=False)
        self.addCleanup(client.close)
        workspace = TaskWorkspaceClient(client, "P3", APP, BAPE_BRAND, lambda: self.proof)
        self.isolated = isolated
        self.queries = []
        self.templates = load_merchant_templates() if isolated else None
        tasks = CouponTasks(workspace, "123", reviewer=review if isolated else None, isolated=isolated,
                            merchant_templates=self.templates)
        auth = CoreEmployeeAuthorizer(self.core, DESK, coupon_tasks=tasks)
        self.p3 = httpx.AsyncClient(transport=httpx.ASGITransport(app=create_asgi_application(auth)),
                                    base_url=DESK, trust_env=False)
        self.addAsyncCleanup(self.p3.aclose)
        self.reader = httpx.AsyncClient(base_url=self.core, trust_env=False)
        self.addAsyncCleanup(self.reader.aclose)

        pw = await async_playwright().start()
        self.addAsyncCleanup(pw.stop)
        profile = self.tmp / self._testMethodName
        extension = self.tmp / (self._testMethodName + "-extension")
        unpack_extension(extension, isolated=isolated)
        if isolated:
            context = await pw.chromium.launch_persistent_context(
                str(profile), channel="chrome", headless=True,
                viewport={"width": 1440, "height": 900}, ignore_default_args=["--disable-extensions"],
                args=["--no-first-run", "--disable-background-networking", "--disable-component-update",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--enable-unsafe-extension-debugging"],
            )
            self.addAsyncCleanup(context.close)
            session = await context.browser.new_browser_cdp_session()
        else:
            context, session = await release_context(pw, profile, self.addCleanup, self.addAsyncCleanup)
        await context.route("**/*", self.route)
        loaded = await session.send("Extensions.loadUnpacked", {"path": str(extension)})
        self.assertTrue(loaded["id"])
        await context.add_cookies([{"name": "__Host-ops-core-csrf", "value": "fixture-csrf",
                                    "url": DESK + "/", "secure": True, "sameSite": "Strict"}])
        self.page = context.pages[0]
        self.page.set_default_timeout(15000)

    async def route(self, route):
        request = route.request
        url = urlsplit(request.url)
        origin = f"{url.scheme}://{url.netloc}"
        if origin == MERCHANT and not self.isolated:
            if request.method == "GET" and url.path == "/newframe/":
                return await route.fulfill(content_type="text/html;charset=utf-8", body=LIBRARY_HTML)
            if request.method == "GET" and url.path == "/api/admin/v1/store/detail":
                return await route.fulfill(json={"statusCode": "100010", "data": {"name": "Bape商城", "id": 123}})
            if request.method == "POST" and url.path == "/api/admin/v1/item/list":
                query = request.post_data_json
                code, status = query["code"], query["listStatus"]
                self.queries.append((request.frame.page, code, status))
                items = [{"code": code}] if status == "2" else []
                return await route.fulfill(json={"statusCode": "100010", "data": {
                    "list": items, "paginator": {"page": 1, "limit": 10, "totalCount": len(items),
                                                "totalPages": len(items), "hasNextPage": False},
                }})
            return await route.abort()
        if origin == SHOP and self.isolated:
            headers = {"Access-Control-Allow-Origin": DESK, "Access-Control-Allow-Headers": "Content-Type",
                       "Access-Control-Allow-Methods": "POST, OPTIONS"}
            if request.method == "OPTIONS":
                return await route.fulfill(headers=headers, json={})
            if request.method != "POST":
                return await route.abort()
            command = request.post_data_json
            self.assertEqual(request.url, SHOP + "/bridge/" + command["action"])
            self.assertEqual(command["environment"], "isolated")
            action = command["action"]
            if action == "apply":
                self.assertIn("confirmed", self.events)
            result = self.shop.handle(command)
            self.events.append(command["step"] if action == "apply" else action)
            self.assertEqual(result["state"], "ready")
            return await route.fulfill(headers=headers, json=result)
        if origin != DESK:
            return await route.abort()

        if request.method == "POST" and url.path == f"/api/p3/v1/brands/{self.brand}/{APP}":
            headers = {"Origin": DESK, "Content-Type": "application/json",
                       "X-CSRF-Token": request.headers.get("x-csrf-token", ""),
                       "Cookie": "__Host-ops-core-session=fixture-session; __Host-ops-core-csrf=fixture-csrf"}
            response = await self.p3.post(url.path, headers=headers, content=request.post_data_buffer)
            operation = request.post_data_json["operation"]
            data = response.json()
            self.assertEqual(response.status_code, 200, (operation, data.get("error")))
            if operation == "confirm":
                self.assertEqual(data["phase"], "running")
                self.events.append("confirmed")
            if operation == "task":
                self.task = data
        elif request.method == "GET" and url.path.startswith("/api/core/v1/"):
            response = await self.reader.get(url.path + ("?" + url.query if url.query else ""))
        elif request.method == "GET" and not url.path.startswith("/api/"):
            target = DIST / ("index.html" if url.path.startswith("/workspace") else url.path.lstrip("/"))
            target = target.resolve()
            if not target.is_relative_to(DIST) or not target.is_file():
                return await route.fulfill(status=404)
            return await route.fulfill(path=target)
        else:
            return await route.fulfill(status=404)
        await route.fulfill(status=response.status_code, body=response.content,
                            content_type="application/json", headers={"Cache-Control": "no-store"})

    async def upload(self, kind, label):
        from playwright.async_api import expect
        from p3.promotion_workbook import read_workbook
        from p3.workbook_tests.isolated_merchant import Merchant
        from p3.workbook_tests.test_isolated_promotions import _new_coupon
        from p3.workbook_tests.test_promotion_workbook import _mutate, sample

        raw = sample("BAPE", self.brand, kind)
        if kind == "COUPON":
            raw = _mutate(raw, _new_coupon)
        if self.isolated:
            self.shop = Merchant(read_workbook(raw, "BAPE", self.brand, kind), merchant_templates=self.templates)
        page = self.page
        await page.goto(DESK + "/workspace")
        await page.get_by_role("link", name="P3 配置工作台").click()
        await page.get_by_role("link", name="创建配置任务").click()
        dialog = page.get_by_role("dialog")
        await dialog.get_by_role("combobox", name="品牌").select_option(label="BAPE")
        await expect(dialog.get_by_role("combobox", name="业务工作台")).to_have_value("P3")
        await dialog.get_by_role("combobox", name="应用").select_option(label="优惠活动配置")
        await dialog.get_by_text(label, exact=True).click()
        self.assertEqual(urlsplit(page.url).path, "/workspace/create")
        self.assertEqual(parse_qs(urlsplit(page.url).query),
                         {"brand_id": [self.brand], "application_id": [APP], "module": ["P3"]})
        await expect(page.locator("html")).to_have_attribute("data-bape-coupon-reader", "1")
        await dialog.locator('input[type="file"]').set_input_files({
            "name": kind + ".xlsx", "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "buffer": raw,
        })
        return dialog

    async def exercise(self, kind, label, steps):
        from playwright.async_api import expect

        await self.setup_workspace(isolated=True)
        dialog = await self.upload(kind, label)
        confirm = dialog.get_by_role("button", name="确认执行", exact=True)
        await expect(confirm).to_be_enabled(timeout=20000)
        progress = dialog.get_by_role("region", name="配置进度")
        await expect(progress).to_contain_text("隔离测试 · 实店未修改")
        self.assertEqual(self.task["phase"], "preview")
        if self.templates is not None:
            family = "SALE" if kind == "SALE" else "COUPON"
            self.assertEqual(self.task["preview"]["template_sha256"],
                             hashlib.sha256(self.templates[family]).hexdigest())
        self.assertEqual(self.events, ["collect"])
        self.assertEqual(self.shop.completed, [])
        self.assertEqual(self.shop.receipts, {})
        self.assertEqual(self.reviews, [])
        task_id = self.task["task_id"]

        await confirm.click()
        await expect(progress.get_by_role("status")).to_contain_text("复查通过", timeout=30000)
        self.assertEqual(self.events, ["collect", "confirmed", *steps, "verify"])
        self.assertEqual(self.shop.completed, steps)
        self.assertEqual(self.reviews, [(kind, self.shop.batch_id, [])])
        self.assertEqual(self.task["task_id"], task_id)
        self.assertEqual(self.task["phase"], "passed")
        self.assertEqual(self.task["differences"], [])

    async def test_create_coupon(self):
        await self.exercise("COUPON", "普通券", ["coupon", "goods", "qr"])

    async def test_release_readonly(self):
        from playwright.async_api import expect

        await self.setup_workspace(isolated=False)
        context = self.page.context
        original = await context.new_page()
        await original.goto(LIBRARY)
        await original.locator("#code").fill("保留我的查询")
        await self.page.bring_to_front()
        dialog = await self.upload("COUPON", "普通券")
        await expect(dialog.get_by_role("button", name="下载待核对文件")).to_be_enabled(timeout=20000)
        await expect(dialog.get_by_role("button", name="确认执行", exact=True)).to_have_count(0)
        self.assertEqual(self.task["phase"], "preview")
        self.assertIs(self.task["can_execute"], False)
        self.assertEqual(self.events, [])
        self.assertEqual(self.reviews, [])
        self.assertCountEqual([(code, status) for _, code, status in self.queries],
                              [(code, status) for code in ("0001", "0002") for status in ("2", "1")])
        dedicated, = {page for page, _, _ in self.queries}
        self.assertNotIn(dedicated, [original, self.page])
        if not dedicated.is_closed():
            await dedicated.wait_for_event("close", timeout=5000)
        self.assertCountEqual(context.pages, [self.page, original])
        await expect(original).to_have_url(LIBRARY)
        await expect(original.locator("#code")).to_have_value("保留我的查询")

    async def test_replace_ladder_products(self):
        await self.exercise("LADDER", "阶梯券", ["coupon", "goods", "qr"])

    async def test_sale(self):
        await self.exercise("SALE", "折扣专区", ["banners", "prices", "navigation", "display"])
