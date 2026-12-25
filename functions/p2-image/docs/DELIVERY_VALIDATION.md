---
document_id: P2-LOCAL-DELIVERY-VALIDATION-20261110
title: "P2 独立工作台本地交付验证"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "待用户指定"
applications: "ops-p2-image、ops-portal"
related_adrs: "未更改平台架构或已冻结契约"
---

# 本地交付验证

来源基线：后端 fd5ebe2、前端 bc0eb31。此次修复提交在各仓库 import/backend-api-20261110、import/p2-frontend-api-20261110 分支上追加，最终提交以 Git 分支 HEAD 为准；不合并 main。

授权：2026-11-10 用户要求“缺什么加上什么，保证上传到仓库的是有效的”，并明确同意“允许本次跳过并继续修复”（缺失 software-delivery-control 1.6.3）。不修改长期治理规则，不扩大为生产部署或完整 Core UAC/数据库契约批准。

## 已修复

- PUT 先验证登录会话、当前品牌授权和角色，再验证工作台令牌及请求来源；普通成员不能用工作台令牌上传，匿名持令牌也不能上传。
- 本地与旧 SSO 账号均需明确品牌授权；每次读取受操作系统权限保护的授权文件，立即执行撤销。管理员没有隐含品牌权限；列表按授权过滤，全品牌管理需完整授权。缺失/损坏配置拒绝业务访问。
- 停用 DAM_SHARED_MANAGEMENT=1；非本机监听禁止关闭登录。
- 双仓装配脚本检查 HTML 所需静态资源，生成 SHA256 清单；本地启动验证装配完整性并强制登录、仅监听 127.0.0.1，运行数据留在源码树外。
- 修复 favicon 被重定向到登录页从而重置 CSRF Cookie 的浏览器登录问题；登录主题 CSS 可匿名加载。
- 缺少初始货盘显示 not_configured 空状态，不伪造可用货盘，不返回初始化 404；前端显示明确待配置提示。
- Compose 需要显式部署数据根目录，默认只发布回环端口；旧 SSO 网络为可选覆盖文件。Dockerfile 会拒绝缺少前端装配产物的构建。

## 实际验证

在 Windows、Python 3.13.9 新建独立 venv，只安装 requirements-web.txt 和 pytest 9.2.0；pip check 通过。没有继承 Anaconda site-packages，不需要 torch、transformers、真实 DAM 或模型即可运行基础服务与以下测试。

在 backend 目录执行：

```powershell
python -B -m pytest -q -p no:cacheprovider tests/test_delivery_security.py tests/test_delivery_assembly.py test_workbench_auth.py tests/test_brand_auth.py test_brand_registry.py test_catalog_api.py test_huopan_columns.py test_admin_routes.py
```

以下为[旧版本](https://github.com/srinnnn/ops-platform-v2/tree/7306631645d973796cc2326f08043a47438cc8da)的验证记录，不能用于当前版本验收。

历史结果为 71 passed，另有 5 subtests passed，59.69 秒。包含真实 HTTP 的 PUT 认证/角色/来源/令牌回归、品牌列表过滤、撤销、缺失/损坏授权、旧 SSO 身份的品牌限制、装配完整性与防覆盖、品牌隔离、表格上传和管理入口。部分既有 SSO 测试使用合成响应，不代表真实 SSO 可用。

同一最小 venv 启动 backend/deployment/run_local.py，用本机 Edge（Playwright channel=msedge）和虚构管理员执行 ops-portal/frontend/tests/smoke_browser.cjs：登录、静态资源、配置 API、管理员页面及退出全部通过；无未捕获 JavaScript 错误、无本源 404。修复过程中曾发生一次 Windows HTTP 连接中断；单测复跑及后续完整回归通过。初次浏览器测试发现的 CSRF/空货盘问题已修复后重新通过。

其他验证：Python AST、修改的 JS/CJS 语法检查、接口文档双仓一致性、增量 diff 空白检查、常见密钥特征扫描通过；Compose config 静态检查通过。来源历史 EOF 空行保持原样，不等同于新增空白错误。未上传虚构账号数据库、运行目录、授权表、密钥、模型或构建 dist。

## 验证边界与后续环境验收

- 以上证明基础独立工作台可从两仓源码装配和运行，权限缺口的本地回归已通过；不是完整平台业务 T1-T4 全部验收通过。
- 实际 Core UAC/统一门户协议接入、ops_p2_db 迁移未实现。旧 SSO 适配器和 SQLite 是来源工作台本地模式，不能冒充平台合规完成。需要批准的契约与实际环境后继续适配，不虚构用户品牌映射或数据模型。
- 真实 DAM、模型推理、外部云视觉、全量业务导出与业务数据效果未验收；按完整 requirements.txt 及实际路径、模型、允许目录、凭据配置后验证。
- Docker daemon 本机未启动；仅验证 Compose 解析，不声称镜像构建、容器运行或 Linux 路径权限已验证。正式域名、证书、网关、SSO 服务及网络需部署阶段实测。
- 未部署、未改变中央项目阶段或长期治理规范、未合并 main。后续应审核本次修复差异与运行说明后，再决定平台接入和部署范围。
