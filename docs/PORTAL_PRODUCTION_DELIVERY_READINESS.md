# Portal 正式交付准备 / Portal production delivery readiness

**PARTIAL** · 已通过本地生产构建与同源验证。公司 Nginx 镜像及真实 SIT 接入待核实。 / The local production build and same-origin checks passed. The company Nginx image and actual SIT routing still need verification.

| 身份 / Identity | 固定值 / Pinned value |
| --- | --- |
| GitHub SOURCE_SHA | `0de3a759a31194307e445543cdf1eaebce6414bd` |
| SOURCE_TREE_ID (`frontend/`) | `6e5739ddf287f6aab7c8fb987f16536dc27fb825` |
| TARGET_BASE_SHA | `b7280e59ac26254374eb823ec9bbf31544cf3d77` |
| DELIVERY_SHA（已冻结 / frozen） | `6e11b7f8924a155446ae66223cfd4d3b06ab57bc` |
| 新候选 / Child candidate | `497217fb17039a5a23b13503696712d5e327d452` · `codex/portal-production-delivery` |

公司构建分支为 `build/portal-bee-static-build`。原 Jenkins、Node 24、pnpm 11.19.0、静态包和仓根容器入口沿用。P2 目录共 27 个受版本控制的文件，其中 22 个 HTML、CSS 和 JS 文件进入 `frontend/dist/workbench/p2`。SIT 路由从 Portal 静态包读取 CSS 和 JS。HTML 和业务 API 通过 P2 后端鉴权，保留原查询、会话 Cookie、Origin 与 CSRF 头。P3 代理保留原路径。未配置的 P2 与 P3 请求返回 503。Core、P1、P4 继续使用原路由。

The company build branch remains `build/portal-bee-static-build`, with its existing Jenkins entry, Node 24, pnpm 11.19.0, archive and root container context. Of the 27 tracked P2 module files, 22 HTML, CSS and JavaScript files ship under `frontend/dist/workbench/p2`. SIT routing serves CSS and JS from the Portal bundle and delegates HTML and API authorization to P2 while forwarding the query, cookie, Origin and CSRF header. P3 preserves its API path. Missing P2 or P3 upstreams return 503. Core, P1 and P4 routes remain available under their existing configuration.

- **修改 / Changed.** `Dockerfile`, `deploy/core-sit.location`, `deploy/nginx.conf`, `deploy/ops-portal`, `docs/CHANGELOG.md`, `frontend/vite.config.ts`, `modules/p2-image/tests/test_core_csrf.cjs`, `modules/p2-image/workbench-path.js`。无新增公司路径。 / No added company paths. [Exact child delta](review-evidence/component-remediation/portal.patch)
- **本地生产构建 / Local production build.** Windows Node 24.19.0、pnpm 11.19.0，锁定依赖安装、类型检查和生产构建通过。Portal 测试 287/287，P2 浏览器请求逻辑测试 10/10。 / Frozen dependency install, typecheck and production build passed. Portal tests passed 287/287 and P2 request logic tests passed 10/10.
- **合成 HTTPS / Synthetic HTTPS.** Windows Nginx 1.28.3 用实际候选路由、真实 P2/P3 应用代码和合成 Core 权限测试。P2 页面、17 个 HTML 引用的静态资源及字节比对、SPA 深链、原三路转发、P2/P3 缺配置 503 均通过。验证 P2 匿名 API 401、匿名页面转到登录、未授权 403、跨品牌 404、CSRF 403 且看板状态保持。P3 匿名 401、无授权或错误 Origin/CSRF 403、合法预览零写入。 / Candidate routing ran against real P2/P3 code and a synthetic Core service. The P2 page, all 17 referenced assets, byte comparisons, SPA fallback, original routes and missing-upstream 503s passed. P2 denied anonymous API access and redirected anonymous page access to login, rejected forbidden scope and bad CSRF, and preserved board state. P3 denied anonymous, ungranted, cross-origin and bad-CSRF requests and returned zero writes on valid preview.
- **待验证 / Pending.** 公司固定 Nginx 基础镜像中的 `http_sub_module`、配置注入与真实员工身份验证均未验；浏览器渲染及公司构建未运行。 `P2_SIT_SERVICE` 和 `P3_SIT_SERVICE` 的真实值待环境审批。 / The pinned company Nginx build, sub-filter module, configured services, actual employee sessions and browser rendering remain unverified.
- **回滚 / Rollback.** 审核后回退子提交，或用上一个已验证 Portal 镜像摘要与配套配置一起切回。真实前一摘要须由部署记录核实。 / Revert the child after review or restore the preceding verified Portal image digest and matching configuration together. Recover the prior digest from the deployment record.

## 第二轮 / Round 2

**PARTIAL。** 本地生产构建、Nginx 路由和浏览器渲染为 PASS。真实公司 Linux 镜像的模块、SIT 和员工身份为 UNKNOWN。 / Local production build, routing and browser rendering passed. The actual company Linux image modules, SIT and employee identity remain unknown.

- **最终候选 / Final candidate** `c6566a0552becd66b7147fd82018877dd197a119`，父提交 `497217fb17039a5a23b13503696712d5e327d452`。公司路径 `deploy/nginx.conf`、`deploy/core-sit.location`、`docs/CHANGELOG.md`。GitHub 另修复 `frontend/deploy/portal-local` 并在 `tests/system/verify.py` 加入隐藏路径回归。 / The previous candidate is the parent. The listed company files changed, alongside the GitHub local entry and the hidden-path regression check.
- **故障修复 / Fix.** 上轮 GitHub 作业 140437578999 的就绪检查请求 `/workbench/p2/healthz`。本地代理原用普通前缀，兜底正则优先返回 503。修复后本地 P2 优先匹配，三处 P2 代理同时拦截以点号开头的路径。P1 无上游时返回 JSON 503。 / The previous readiness check targeted the P2 health route. The fallback regex took precedence over the local prefix and returned 503. The corrected P2 prefix takes precedence and all three P2 proxy entry points deny dot-prefixed paths. An unconfigured P1 route returns JSON 503. [Prior GitHub run](https://github.com/srinnnn/ops-platform-v2/actions/runs/45978905534/job/140437578999)
- **本地证据 / Local evidence.** Node 24.19.0、pnpm 11.19.0 类型检查、生产构建通过。官方 Windows Nginx 1.29.1 的 `nginx -V` 显示 `http_sub_module`，实际配置语法检查与替换通过。公司入口变量注入验证了有效、缺失、非法和非 SIT 四类输入。通过登录跳转、未授权员工/品牌、错误 Origin/CSRF、上游缺失、旧路由、隐藏路径等 HTTPS 测试。 / Typecheck and production build passed. Official Windows Nginx 1.29.1 includes the sub-filter module, and the actual routing rules passed syntax and HTTPS checks. Startup script fixtures covered valid, absent, malformed and non-SIT settings. HTTPS checks covered login redirect, ungranted scope, bad Origin/CSRF, missing upstreams, existing routes and hidden paths.
- **浏览器 / Browser.** 独立 Edge 进程只信任本地合成证书的公钥。1440×900 首页和 390×844 深链均显示已鉴权品牌和工作台，17 个引用资源分别返回 200，刷新成功，错误 CSRF 返回 403，跨域读取失败，无未捕获页面异常。Ego 无法信任合成证书。 / Isolated Edge pinned the synthetic local certificate's public key. The desktop home and narrow deep link rendered with the authorized brand, each loaded all 17 references, refresh worked, bad CSRF returned 403 and cross-origin reads were blocked. No page exceptions were observed. Ego did not trust the synthetic certificate.
- **独立复审 / Independent review.** 首轮发现 `^~` 会跳过服务级隐藏路径拒绝。已修复并由同一审核者复核。实际公司基座仍需按固定 Linux 摘要运行 `nginx -V` 和 `nginx -t`，再核实真实上游及员工授权。 / The first review identified hidden-path handling under `^~`. The reviewer verified the correction. Run both Nginx checks against the pinned company Linux digest and confirm actual upstreams and employee access before promotion.
