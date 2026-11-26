# Portal 本地容器 / Portal local container

此配置用于 V2 本地隔离验证。公司构建仍使用原 Portal Dockerfile、SIT 配置和运行镜像。
This configuration is for isolated V2 development. Company builds continue to use the original Portal Dockerfile, SIT configuration, and runtime image.

在 V2 仓库根目录构建 / Build from the V2 repository root

```powershell
docker build --platform linux/amd64 -f frontend/Dockerfile.local -t ops-v2-portal:local frontend
```

仅预览静态内容 / Preview the static assets independently

```powershell
docker run --rm -p 127.0.0.1:19447:8080 --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp/portal-nginx:uid=101,gid=101,mode=0700 ops-v2-portal:local
```

访问 `http://127.0.0.1:19447/`。健康端点 `/customize_health` 检查静态容器。未配置的 API 和 P1 入口返回 503。
Open `http://127.0.0.1:19447/`. The `/customize_health` endpoint checks the static container. Unconfigured API and P1 routes return 503.

在同一 Docker 测试网络上配置服务的 DNS 别名。设置 `PORTAL_CORE_UPSTREAM=core-fixture:8000` 后，`/api/core/` 会使用 Core 测试服务。设置 `PORTAL_FUNCTIONS_UPSTREAM=functions-fixture:8000` 后，`/api/p3/v1/`、`/api/p4/` 和 `/p1/` 会使用 Functions 测试服务。使用各自的实际测试端口。HTTP 回环入口用于合成联调和静态预览。涉及安全 Cookie 的验证应单独使用合成 TLS 入口及对应 Core Origin 配置。
Assign DNS aliases to services on the same Docker test network. Set `PORTAL_CORE_UPSTREAM=core-fixture:8000` for `/api/core/` and `PORTAL_FUNCTIONS_UPSTREAM=functions-fixture:8000` for `/api/p3/v1/`, `/api/p4/`, and `/p1/`, using the actual test ports. The HTTP loopback entry point supports synthetic integration and static preview. Secure-cookie tests require a separate synthetic TLS entry point and matching Core origin configuration.

## 三容器 HTTPS 验收 / Three-container HTTPS acceptance

Core、Functions 和 Portal 共享隔离网络命名空间。唯一浏览器源是 `https://localhost:18443`，Core 的 `PublicOrigin` 和 P2 的 `DAM_PUBLIC_ORIGIN` 均使用该值。Portal 在该模式只监听 18443，8080 由 Functions 使用。
Core, Functions, and Portal share an isolated network namespace. The browser uses one origin, `https://localhost:18443`. Use that value for Core `PublicOrigin` and P2 `DAM_PUBLIC_ORIGIN`. Portal listens only on 18443 in this mode, leaving 8080 for Functions.

| Portal 变量 / Environment variable | 验收值 / Fixture value |
| --- | --- |
| `PORTAL_LOCAL_HTTPS` | `1` |
| `PORTAL_CORE_UPSTREAM` | `127.0.0.1:8000` |
| `PORTAL_FUNCTIONS_UPSTREAM` | `127.0.0.1:8080` |
| `PORTAL_P2_UPSTREAM` | `127.0.0.1:8766` |

将临时 TLS 材料以只读方式挂载到 `/run/portal-fixture-tls`。`tls.crt` 必须包含 `DNS:localhost` 并可用于验证本次合成证书。`tls.key` 和 `tls.crt` 必须对容器 UID 101 可读。测试客户端仅在隔离环境中信任本次证书。
Mount the temporary TLS materials read-only at `/run/portal-fixture-tls`. The `tls.crt` file must contain `DNS:localhost` and be usable to verify the fixture certificate. Container UID 101 must be able to read `tls.key` and `tls.crt`. Trust the fixture certificate only in the isolated test client.

完成 Portal 合成员工登录后，同一浏览器会话打开 `/workbench/p2/?brand=FIXTURE`。验收入口剥离前缀，将 P2 页面、静态资源与请求转到 P2 原有路径。代理移除 Referer，静态资源在未指定品牌时使用唯一验收品牌 `FIXTURE`。Core API 仍位于 `/api/core/`，P2 后端继续检查品牌、应用权限、Origin 和 CSRF。
After the synthetic employee signs in through Portal, open `/workbench/p2/?brand=FIXTURE` in the same browser session. The fixture gateway strips the mount prefix for P2 pages, assets, and requests. The proxy removes Referer and supplies the single fixture brand `FIXTURE` when no brand was supplied. Core APIs remain at `/api/core/`. The P2 backend continues to check brand and application permissions, Origin, and CSRF.

浏览器等待 P2 `/auth/me` 和 `/api/brands` 均通过带前缀地址返回 200。确认 `window.workbenchRole` 为 `member`，`#brand-scope-status` 以「当前品牌：」开头且 `#tab-text-search` 可见。在 `#vector-query` 输入 `FIXTURE-0001最新实际售价是多少`，点击 `#vector-search`。确认带前缀的 POST 返回 200，响应为 `mode=price`，空合成价格库在 `#search-status` 显示「请先同步商品表中的实际售价」。可在货盘标签切换两个合成货盘，同时核对 POST 结果与后续 GET 的 `active_id`。验证请求包含 CSRF 头时只记录存在性。
In the browser, wait for the prefixed P2 `/auth/me` and `/api/brands` requests to return 200. Check that `window.workbenchRole` is `member`, `#brand-scope-status` begins with `当前品牌：`, and `#tab-text-search` is visible. Enter `FIXTURE-0001最新实际售价是多少` in `#vector-query` and click `#vector-search`. Verify a 200 prefixed POST with `mode=price`. With the empty fixture price store, `#search-status` displays `请先同步商品表中的实际售价`. To exercise a write, switch between the two synthetic boards in the board tab, then verify the POST response and `active_id` in a subsequent GET. Record only the presence of the CSRF header.

该验收覆盖选品工作台的启动、结构化价格问题和合成货盘。真实 DAM、向量模型、导出、上传、管理页面和公司 UAC 需各自验证。
The fixture covers workbench startup, a structured price question, and synthetic boards. Live DAM, vector models, exports, uploads, administration pages, and company UAC require their own verification.

Vite 本地 HTTPS 开发入口需单独设置 `PORTAL_P3_TARGET` 为承载 P3 接口的测试监听器的回环 origin。未设置时 P3 路径返回 503。测试监听器继续核对 Core 会话、Origin、CSRF 和按品牌应用授权。此配置仅启用 API 转发。
Set `PORTAL_P3_TARGET` separately for the Vite local HTTPS entry point. It must be the loopback origin of the test listener serving the P3 APIs. P3 paths return 503 when unset. The listener remains responsible for the Core session, Origin, CSRF, and brand/application authorization. This configuration enables API forwarding only.

按 Ctrl+C 停止以上容器。运行在后台时，使用专属测试容器名称执行 `docker stop`。
Use Ctrl+C to stop the container above. For detached containers, run `docker stop` against the dedicated test container name.
