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
from urllib.parse import parse_qs, urlsplit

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
        ("GET", f"{P2}/auth/me"),
        ("GET", f"{P2}/api/brands"),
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
                if key == ("GET", f"{P2}/auth/me") and parse_qs(url.query).get("brand") != [BRAND]:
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
    visible_text(browser, "h1#workspace-title", "portal_shell", lambda text: text == "品牌工作台")
    visible_text(browser, "button.account-trigger", "portal_account",
                 lambda text: portal_employee["name"] in text and "已登录" in text)

    browser.get(f"{ORIGIN}{P2}/?brand={BRAND}")
    _, p2_employee = traffic.response("GET", f"{P2}/auth/me", "p2_core_identity")
    require(
        p2_employee.get("auth_mode") == "core" and p2_employee.get("role") == "member"
        and p2_employee.get("username") == client["employee_id"] and p2_employee.get("brand") == BRAND,
        "p2_employee",
    )
    _, brand_directory = traffic.response("GET", f"{P2}/api/brands", "p2_brand_directory")
    require([brand["code"] for brand in brand_directory["brands"]] == [BRAND], "p2_authorized_brand")
    visible_text(browser, "#brand-scope-status", "p2_brand_scope", lambda text: text.startswith("当前品牌："))
    require(
        browser.title == "选品工作台" and browser.execute_script("return window.workbenchRole") == "member",
        "p2_shell",
    )
    require(browser.find_element(By.ID, "tab-text-search").is_displayed(), "p2_search_panel")

    # A supported structured price question uses the synthetic local price store.
    browser.find_element(By.ID, "vector-query").send_keys("FIXTURE-0001最新实际售价是多少")
    browser.find_element(By.ID, "vector-search").click()
    price, data = traffic.response("POST", f"{P2}/api/vector/search", "p2_price")
    for header_check in ("brand_scoped", "same_origin", "csrf_valid"):
        require(price[header_check], f"p2_price_{header_check}")
    require(data.get("mode") == "price" and data["price_answer"]["kind"] == "not_ready", "p2_local_price_store")
    visible_text(browser, "#search-status", "p2_price_render", lambda text: text == "请先同步商品表中的实际售价")
    return {
        "portal_core_identity": 200, "portal_shell": True,
        "p2_core_identity": 200, "p2_brand_directory": 200, "p2_initialization": True,
        "p2_price_request": 200, "p2_price_csrf_origin": True, "p2_price_rendered": True,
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
