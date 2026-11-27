# 选品工作台前端 / Image workbench frontend

本目录包含独立 DAM 选品工作台的原生 HTML、CSS 和 JavaScript。它使用 P2 后端提供的同源静态资源和 API。
This directory contains the standalone DAM image workbench in native HTML, CSS, and JavaScript. The P2 backend serves its static assets and APIs on the same origin.

从 V2 仓库根目录装配 / Assemble from the V2 repository root

```powershell
python functions/p2-image/backend/deployment/assemble_frontend.py --frontend frontend/modules/p2-image
```

脚本将静态资源复制到 `functions/p2-image/backend/image_naming_ui/dist`，生成逐文件 SHA256 清单。源码无需安装前端构建依赖。已装配的后端可从[运行说明](../../../functions/p2-image/backend/deployment/LOCAL_DELIVERY.md)启动。
The script copies static assets to `functions/p2-image/backend/image_naming_ui/dist` and writes per-file SHA256 hashes. Source assembly requires no frontend package installation. See the [P2 runtime instructions](../../../functions/p2-image/backend/deployment/LOCAL_DELIVERY.md) to start the assembled service.

V2 的同一提交固定前后端来源。此独立候选的旧 SSO、本地 SQLite 和模型或 DAM 接入各自按真实环境验收。
One V2 commit pins both sources. The standalone candidate's legacy SSO, local SQLite, and model or DAM integration each require verification in their respective environments.

## Core 模式 / Core mode

工作台使用现有 `/auth/me` 响应确认 Core 模式。只有 P2 契约允许的同源会员 POST 从 `__Host-ops-core-csrf` 读取并发送 `X-CSRF-Token`，且拒绝跟随重定向。缺少 Cookie 时由后端拒绝该请求。GET、管理端、上传和独立模式仍沿用原行为。Core 退出由门户负责。
The workbench uses the existing `/auth/me` response to confirm Core mode. Only same-origin member POST routes listed by the P2 contract send `X-CSRF-Token` from `__Host-ops-core-csrf`, with redirects disabled. The backend rejects requests without the cookie. GET, administration, upload, and standalone behavior are preserved. The Portal owns Core logout.

三容器合成验收可通过同源 Portal 前缀打开成员工作台。见 [V2 本地容器](../../docs/V2_LOCAL_CONTAINER.md#三容器-https-验收--three-container-https-acceptance)。
The three-container fixture serves the member workbench under a same-origin Portal prefix. See the [V2 local container guide](../../docs/V2_LOCAL_CONTAINER.md#三容器-https-验收--three-container-https-acceptance).

## 验证 / Verification

从本目录运行 `node --test tests/test_core_csrf.cjs`，用合成请求验证 Core CSRF 行为。
Run `node --test tests/test_core_csrf.cjs` from this directory to verify Core CSRF handling with synthetic requests.

两个组件测试使用 Node 24 和 jsdom 26.1.0。将工作目录切到已装配的 P2 后端，分别执行 `tests/test_admin_page.cjs` 和 `tests/test_library_status_ui.cjs` 的绝对路径，传入已安装 jsdom 的绝对路径。
The two component tests use Node 24 and jsdom 26.1.0. From the assembled P2 backend directory, run the absolute paths to `tests/test_admin_page.cjs` and `tests/test_library_status_ui.cjs`, passing the absolute path to the installed jsdom package.

浏览器冒烟依赖 Playwright 与 Chromium。仅使用独立本地后端和虚构测试身份。若使用本机 Edge，可设置 `P2_TEST_BROWSER_CHANNEL=msedge`。
Browser smoke testing uses Playwright and Chromium. Use an isolated local backend and a synthetic test identity. Set `P2_TEST_BROWSER_CHANNEL=msedge` to use an installed Edge browser.

```powershell
$env:P2_TEST_USERNAME='synthetic-test-user'
$env:P2_TEST_PASSWORD='<synthetic test password>'
node frontend/modules/p2-image/tests/smoke_browser.cjs playwright http://127.0.0.1:8766
```

冒烟测试覆盖登录、静态资源、配置 API、管理员入口、退出、未捕获 JS 错误和 404。
The smoke covers sign-in, static assets, the configuration API, administration entry, logout, uncaught JavaScript errors, and 404 responses.
