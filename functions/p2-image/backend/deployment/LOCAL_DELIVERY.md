# P2 前后端本地交付

本入口用于审核现有工作台；不代表统一门户、Core UAC、ops_p2_db 或真实 DAM 已验收。2026-11-10 用户授权修复并允许本次跳过缺失的 software-delivery-control；不修改长期治理要求，不授予生产发布权限。

## 装配与启动（Python 3.13）

两个仓库使用同一批审核分支，路径可自行调整。在 ops-p2-image/backend 中执行：

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements-web.txt
.venv\Scripts\python deployment/assemble_frontend.py --frontend D:/codex/ops-portal-import/frontend
```

创建位于源码目录之外的运行目录（以下示例 D:/p2-runtime），将 brand-access.example.json 复制为 D:/p2-runtime/brand-access.local.json；将 users 中的键改为实际账号，值明确填写该账号可访问的品牌码。没有授权则拒绝访问，管理员也必须列出品牌。文件只由本机管理员维护，禁止提供给 Web 上传功能或提交真实账号授权表。使用操作系统权限保护该文件，修改时以临时文件加原子替换更新。

在同一个运行目录中准备 `brands.json`。全新测试目录可以使用下列虚构示例。已有登记文件请保留，部署时使用各项目自己的编码，并把它与账号授权和访问地址中的编码对齐。

```json
{"version":1,"brands":[{"code":"DEMO","name":"示例甲","aliases":[],"folder_ids":[]}]}
```

每个项目使用 `brands/<编码>/data/`，只在本项目目录配置 `products.xlsx`、`images/`、`brand_profile.json` 和 `huopan_config.json`。启动时必须有启用的登记。未登记的旧文件和全局图池不会分给任何项目。容器挂载时登记文件位于 `/data/brands.json`，账号授权另行配置。


创建本地管理员（密码交互输入，不出现在命令中）：

```powershell
.venv\Scripts\python image_naming_ui/workbench_auth.py add admin --role admin --database D:/p2-runtime/auth/accounts.sqlite
.venv\Scripts\python deployment/run_local.py --data D:/p2-runtime --grants D:/p2-runtime/brand-access.local.json
```

访问 http://127.0.0.1:8766/login?brand=DEMO 。本地入口强制登录、仅监听回环地址。新增普通成员使用同一账号管理脚本的 --role member，并在授权文件中分配品牌。品牌管理等全局操作要求管理员具有全部注册品牌的授权；新品牌创建后需先更新授权文件才可访问。

前端是同源静态 HTML/CSS/JS，无 npm 构建；assemble_frontend.py 验证必要文件并生成 SHA256 清单。不要单独用 file:// 或另一端口静态服务访问并假定接口可通。构建产物 dist 不提交 Git；每次切换前端版本后重新装配。两个仓库各有源码，部署时需要二者的固定提交。

## 能力依赖和数据库边界

requirements-web.txt 只支持基础 UI、登录、本地表格 API。图片向量构建/推理、云端视觉、DAM 上传需要安装完整 requirements.txt，另配模型、凭据、允许目录及数据。未配置时相关功能不能作为已验证能力。浏览器从获准后端读取数据，不直接访问数据库。

此来源工作台使用运行目录内的 SQLite 保存账号、商品、价格和向量；不是平台规划的 ops_p2_db，未迁移平台数据库，未连接其他应用业务库。本次不凭空实现未冻结的 Core 身份/数据库契约。统一门户接入仍须依据批准契约实现、联调与验收；当前仅保留旧 SSO 适配入口，不能当作 Core 已集成。

## Docker 部署准备

显式配置 DAM_DEPLOY_ROOT 为部署数据根目录的绝对路径（其下包含 runtime/ 与 models/），避免 Windows 没有 HOME 时错误挂载。compose config 可在不启动 Docker 的情况下检查配置。旧 deploy.sh 仍会将其默认为原 Linux 目录；本地验收优先使用上面的 Python 启动入口。

先装配 frontend；Dockerfile 会拒绝缺少首页、登录页或装配清单的构建。默认 compose 仅发布 127.0.0.1:19100，不再开放 0.0.0.0:19103，也不再强依赖外部 SSO 网络。把授权文件放到挂载运行目录的 config/brand-access.local.json，使用账号管理命令在挂载的 auth/accounts.sqlite 创建账户。

正式 HTTPS 入口配置 DAM_PUBLIC_ORIGIN=https://实际域名 并保持 DAM_COOKIE_SECURE=1；若仅通过本机 SSH 隧道 HTTP 验证，显式设置 DAM_COOKIE_SECURE=0、DAM_PUBLIC_ORIGIN=http://127.0.0.1:19100。不要把这一 HTTP 测试配置用于公开入口。认证配置与授权文件缺失时服务应拒绝业务访问。

仅需连接旧 SSO 时显式叠加 compose.sso.yaml，并提供旧 SSO 环境文件及 brand-platform-auth 网络；仍需本地品牌授权文件，旧 SSO 只验证身份。不要把旧 SSO 响应假定为 Core UAC 契约。Docker daemon、正式网关/证书和真实环境需要部署阶段独立验收。

## 测试

```powershell
python -m pip install pytest
python -B -m pytest -q -p no:cacheprovider tests/test_delivery_security.py test_workbench_auth.py tests/test_brand_auth.py test_brand_registry.py test_catalog_api.py test_huopan_columns.py test_admin_routes.py
```

测试使用虚构账号、临时目录及本机 HTTP，不需要 DAM 或模型凭据。结果与环境限制见仓库 docs/DELIVERY_VALIDATION.md。上传 PUT 现在要求会话、角色、品牌授权、同源和工作台令牌；有令牌的匿名请求也被拒绝。品牌授权配置缺失/损坏为 503，未授权品牌为 403。
