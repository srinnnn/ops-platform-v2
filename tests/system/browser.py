"""Drive Portal and P2 through one disposable Chrome session."""

from base64 import b64decode, b64encode
from hashlib import sha256
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
from shutil import which
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from selenium import webdriver
from selenium.common.exceptions import TimeoutException, WebDriverException
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait


ORIGIN = "https://localhost:18443"
P2 = "/workbench/p2"
BRAND = "FIXTURE"
SESSION_COOKIE = "__Host-ops-core-session"
CSRF_COOKIE = "__Host-ops-core-csrf"


class CheckFailed(Exception):
    """A stage name suitable for CI output."""


def require(condition, stage):
    if not condition:
        raise CheckFailed(stage)


def spki(certificate):
    public_pem = subprocess.run(
        ["openssl", "x509", "-in", str(certificate), "-noout", "-pubkey"],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ).stdout
    public_der = subprocess.run(
        ["openssl", "pkey", "-pubin", "-outform", "DER"],
        input=public_pem, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ).stdout
    return b64encode(sha256(public_der).digest()).decode("ascii")


def browser_options(profile, certificate):
    chrome = which("google-chrome") or which("google-chrome-stable") or which("chrome")
    if not chrome and os.name == "nt":
        system_chrome = Path(os.environ["ProgramFiles"]) / "Google/Chrome/Application/chrome.exe"
        chrome = str(system_chrome) if system_chrome.is_file() else None
    require(chrome, "chrome_executable")
    options = Options()
    options.binary_location = chrome
    options.page_load_strategy = "eager"
    options.set_capability("acceptInsecureCerts", False)
    options.set_capability("goog:loggingPrefs", {"performance": "ALL"})
    for flag in (
        "--headless", "--window-size=1440,1000", "--disable-background-networking",
        "--disable-sync", "--no-default-browser-check", "--no-first-run", "--no-proxy-server",
        "--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND",
        f"--user-data-dir={profile}",
        f"--ignore-certificate-errors-spki-list={spki(certificate)}",
    ):
        options.add_argument(flag)
    return options


def chrome_service():
    driver = which("chromedriver")
    vendor_dir = os.environ.get("CHROMEWEBDRIVER", "/usr/local/share/chromedriver-linux64")
    if not driver:
        installed = Path(vendor_dir) / ("chromedriver.exe" if os.name == "nt" else "chromedriver")
        driver = str(installed) if installed.is_file() else None
    require(driver, "chromedriver_executable")
    return Service(executable_path=driver, log_output=subprocess.DEVNULL)


class BrowserTraffic:
    """Keep only the same-origin responses asserted by this journey."""

    watched = {
        ("GET", "/api/core/v1/me"),
        ("POST", f"{P2}/api/vector/search"),
    }

    def __init__(self, browser, csrf):
        self.browser = browser
        self.csrf = csrf
        self.pending = {}
        self.responses = {}
        self.post_headers = {}

    def poll(self):
        for entry in self.browser.get_log("performance"):
            event = json.loads(entry["message"])["message"]
            kind, params = event["method"], event["params"]
            request_id = params.get("requestId")
            if kind == "Network.requestWillBeSentExtraInfo":
                # Chrome reports the wire headers separately and can deliver this event first.
                headers = {name.lower(): value for name, value in params["headers"].items()}
                if "origin" in headers or "x-csrf-token" in headers:
                    self.post_headers[request_id] = {
                        "brand_scoped": headers.get("x-brand-code") == BRAND,
                        "same_origin": headers.get("origin") == ORIGIN,
                        "csrf_valid": headers.get("x-csrf-token") == self.csrf,
                    }
            elif kind == "Network.requestWillBeSent":
                request = params["request"]
                url = urlsplit(request["url"])
                key = request["method"], url.path
                if f"{url.scheme}://{url.netloc}" != ORIGIN or key not in self.watched:
                    continue
                self.pending[request_id] = {"key": key}
            elif request_id in self.pending:
                receipt = self.pending[request_id]
                if kind == "Network.responseReceived":
                    receipt["status"] = int(params["response"]["status"])
                elif kind == "Network.loadingFinished" and "status" in receipt:
                    self.pending.pop(request_id)
                    self.responses[receipt["key"]] = request_id, receipt
                elif kind == "Network.loadingFailed":
                    self.pending.pop(request_id)

    def response(self, method, path, stage):
        key = method, path

        def received(_driver):
            self.poll()
            result = self.responses.get(key)
            if result and method == "POST":
                request_id, receipt = result
                if request_id not in self.post_headers:
                    return False
                receipt.update(self.post_headers[request_id])
            return result

        try:
            request_id, receipt = WebDriverWait(self.browser, 35).until(received)
        except TimeoutException:
            raise CheckFailed(f"{stage}_request") from None
        require(receipt["status"] == 200, f"{stage}_status_{receipt['status']}")
        body = self.browser.execute_cdp_cmd("Network.getResponseBody", {"requestId": request_id})
        return receipt, json.loads(b64decode(body["body"]) if body["base64Encoded"] else body["body"])


def browser_cookies(browser, client):
    cookie = SimpleCookie(client["cookie"])
    require(set(cookie) == {SESSION_COOKIE, CSRF_COOKIE}, "fixture_cookie_scope")
    require(client["public_origin"] == ORIGIN and cookie[CSRF_COOKIE].value == client["csrf"], "fixture_origin")
    browser.execute_cdp_cmd("Network.enable", {"maxTotalBufferSize": 4 * 1024 * 1024})
    for name in (SESSION_COOKIE, CSRF_COOKIE):
        result = browser.execute_cdp_cmd("Network.setCookie", {
            "url": ORIGIN + "/", "name": name, "value": cookie[name].value, "path": "/",
            "secure": True, "httpOnly": name == SESSION_COOKIE, "sameSite": "Lax",
        })
        require(result.get("success") is True, "fixture_cookie_install")


def visible_text(browser, selector, stage, expected):
    def text_if_visible(driver):
        element = driver.find_element(By.CSS_SELECTOR, selector)
        if element.is_displayed():
            text = element.text
            if expected(text):
                return text
        return False

    try:
        return WebDriverWait(browser, 25).until(text_if_visible)
    except TimeoutException:
        raise CheckFailed(stage) from None


def journey(browser, client):
    browser.set_page_load_timeout(35)
    browser_cookies(browser, client)
    traffic = BrowserTraffic(browser, client["csrf"])
    browser.get(ORIGIN + "/brands")
    _, portal_employee = traffic.response("GET", "/api/core/v1/me", "portal_core_identity")
    require(
        portal_employee["employee_id"] == client["employee_id"] and portal_employee["is_superadmin"] is False,
        "portal_employee",
    )
    visible_text(browser, ".dw-crumb [aria-current='page']", "portal_shell", lambda text: text == "工作总览")
    require(urlsplit(browser.current_url).path == "/workspace", "legacy_brand_redirect")
    visible_text(browser, ".dw-side-account strong", "portal_account", lambda text: text == portal_employee["name"])
    browser.find_element(By.CSS_SELECTOR, "a[href^='/workspace/p2']").click()
    visible_text(browser, ".dw-page-head h1", "portal_p2_shell", lambda text: text == "素材工作台")

    # Exercise the preserved same-origin JSON interfaces from the employee shell.
    checks = browser.execute_async_script("""
        const [prefix, brand, csrf, done] = arguments;
        (async () => {
          const scope = '?brand=' + encodeURIComponent(brand);
          const request = (path, options) => fetch(prefix + path + scope, options);
          const oldPage = await request('/');
          const oldAsset = await request('/app.js');
          const me = await request('/auth/me');
          const employee = await me.json();
          const directory = await request('/api/brands');
          const brands = await directory.json();
          const config = await (await request('/api/config')).json();
          const price = await request('/api/vector/search', {
            method: 'POST',
            headers: {'Content-Type':'application/json', 'X-Brand-Code':brand,
                      'X-CSRF-Token':csrf, 'X-Workbench-Token':config.token},
            body: JSON.stringify({query:'FIXTURE-0001最新实际售价是多少', top_k:10})
          });
          await price.json();
          done({retired:[oldPage.status,oldAsset.status], identity:me.status, employee,
                directory:directory.status, brands});
        })().catch(() => done({}));
    """, P2, BRAND, client["csrf"])
    require(checks.get("retired") == [404, 404], "p2_standalone_retired")
    require(checks["identity"] == 200, "p2_identity_status")
    p2_employee = checks["employee"]
    require(
        p2_employee.get("auth_mode") == "core" and p2_employee.get("role") == "member"
        and p2_employee.get("username") == client["employee_id"] and p2_employee.get("brand") == BRAND,
        "p2_employee",
    )
    require(checks["directory"] == 200, "p2_directory_status")
    brand_directory = checks["brands"]
    require([brand["code"] for brand in brand_directory["brands"]] == [BRAND], "p2_authorized_brand")
    price, data = traffic.response("POST", f"{P2}/api/vector/search", "p2_price")
    for header_check in ("brand_scoped", "same_origin", "csrf_valid"):
        require(price[header_check], f"p2_price_{header_check}")
    require(data.get("mode") == "price" and data["price_answer"]["kind"] == "not_ready", "p2_local_price_store")
    return {
        "portal_core_identity": 200, "portal_shell": True, "portal_p2_shell": True,
        "p2_core_identity": 200, "p2_brand_directory": 200, "p2_standalone": 404,
        "p2_price_request": 200, "p2_price_csrf_origin": True,
    }


def main():
    if len(sys.argv) != 2:
        sys.exit("Usage: browser.py RUN_DIRECTORY")
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        sys.exit("Browser system check failed at chrome_requires_unprivileged_user")
    run = Path(sys.argv[1]).resolve()
    stage = "fixture_inputs"
    try:
        client = json.loads((run / "core/client.json").read_text(encoding="utf-8"))
        with TemporaryDirectory(prefix="chrome-", dir=run) as profile:
            stage = "chrome_startup"
            options = browser_options(profile, run / "tls/tls.crt")
            with webdriver.Chrome(service=chrome_service(), options=options) as browser:
                stage = "browser_journey"
                results = journey(browser, client)
        stage = "browser_results"
        with (run / "browser-results.json").open("x", encoding="utf-8") as result:
            json.dump(results, result, sort_keys=True)
            result.write("\n")
    except CheckFailed as exc:
        sys.exit(f"Browser system check failed at {exc}")
    except (KeyError, OSError, ValueError, WebDriverException, subprocess.SubprocessError):
        sys.exit(f"Browser system check failed at {stage}")
    print(f"Browser system checks passed ({len(results)})")


if __name__ == "__main__":
    main()
