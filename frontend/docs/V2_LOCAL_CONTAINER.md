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

访问 `http://127.0.0.1:19447/`。健康端点 `/customize_health` 检查静态容器。服务未配置时，保留的 API 返回 503。旧的 P1 与 P2 工作台页面返回 404。
Open `http://127.0.0.1:19447/`. The `/customize_health` endpoint checks the static container. Unconfigured API routes return 503. Retired P1 and P2 pages return 404.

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

从 Portal 入口完成合成员工登录，打开 `/workspace`，选择测试品牌并核对 P1 至 P4 的授权范围。用超级管理员身份打开 `/admin/cockpit`，用普通员工身份核对同一管理路径的拒绝提示。

在隔离环境中按 [系统验收说明](../../tests/system/README.md) 核对页面与接口。旧 P2 页面 `/workbench/p2/?brand=FIXTURE` 应返回 404。P2 的身份、货盘等服务调用继续由同源接口核对员工权限与 CSRF。验收使用合成身份与测试数据。

Vite 本地 HTTPS 开发入口需单独设置 `PORTAL_P3_TARGET` 为承载 P3 接口的测试监听器的回环 origin。未设置时 P3 路径返回 503。测试监听器继续核对 Core 会话、Origin、CSRF 和按品牌应用授权。此配置仅启用 API 转发。
Set `PORTAL_P3_TARGET` separately for the Vite local HTTPS entry point. It must be the loopback origin of the test listener serving the P3 APIs. P3 paths return 503 when unset. The listener remains responsible for the Core session, Origin, CSRF, and brand/application authorization. This configuration enables API forwarding only.

按 Ctrl+C 停止以上容器。运行在后台时，使用专属测试容器名称执行 `docker stop`。
Use Ctrl+C to stop the container above. For detached containers, run `docker stop` against the dedicated test container name.
