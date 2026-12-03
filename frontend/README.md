---
document_id: OPS-PORTAL-README-MD
title: "ops-portal"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-18
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

# ops-portal

## 当前工作入口

员工从「员工数字工作站」选择品牌并办理工作。管理员从「管理中心」进入员工、品牌、授权、审计、文件和其他受控资源管理。原品牌工作台、独立工具集、欢迎页和独立管理详情外框已从 Portal 页面导航移除。历史链接由 Portal 路由处理。

管理中心的「安全与审核」集中查看审计记录和使用统计。「员工管理」集中管理员工账号、角色模板和员工授权。旧书签会进入对应栏目。

此次交付仅包含 Portal。Core 和 Functions 沿用各自现行部署，设备接单与授权状态由现有服务裁决。

V2 源码包含迁移前的构建和发版证据，历史环境地址使用保留示例。公司构建和 SIT 部署参数由相应受控环境注入。

V2 preserves pre-migration build and release evidence with reserved example hostnames. Company builds and SIT deployments receive configuration from their managed environments.

未登录时，员工通过「公司统一登录」进入工作站。登录页使用本地品牌图标，登录后从 Core 读取可见品牌、已开通应用与员工权限。工作站按品牌展示 P1 至 P4 的授权范围，并提供执行记录、数据字典和使用反馈。

超级管理员可在管理中心维护员工、品牌、应用与授权，办理文件上传和授权下载，查看审计与运行记录。员工 UAC 登记和绑定见[接入与验证记录](docs/PORTAL_EMPLOYEE_UAC_ENROLLMENT.md)。

公司构建接入使用根目录 `Jenkinsfile`，源码来自公司 GitLab `rsc-1zu/ops-portal`。BEE #7 / 1342473 已实际通过：Node v24.21.0 / pnpm 11.19.0、TypeScript、26 文件 / 201 项测试、Vite、两包 SHA256 自检和归档。流程显式选择公司 NVM 的已安装 Node 24，缺少固定 pnpm 时仅安装到本 Job 临时目录，不改共享默认工具链。步骤、固定源码和最新结果见 [公司构建目标卡](docs/PORTAL_BEE_BUILD_V1.md)。按用户要求不运行本地生产构建；公司构建成功不代表镜像已推送或部署。

容器构建入口：[Jenkinsfile](Jenkinsfile)、[Dockerfile](Dockerfile)、[镜像检查与推送脚本](tools/bee-build-image.sh)、[Nginx 配置](deploy/nginx.conf)。公司流程在全量测试与静态包归档后，通过 `PORTAL_NGINX_IMAGE` 使用 Harbor 中已核对的固定 digest 构建镜像，按 SIT 的 UID 700 验证未覆盖挂载的原始运行目录，再独立验证只读运行、8080 健康、SPA、资源、SIT 同源 Core API 转发、其他 API 的拒绝响应及优雅退出，随后按公司受控设置 `PORTAL_IMAGE_REPOSITORY` 推送当前源码版本到批准镜像仓库；记录 push 返回的 digest，推送后结束。实际结果见交付报告；流水线不创建 BEE 发布或部署，SIT 重发按明确授权通过 CLI 单独执行。用法见 [公司容器构建说明](docs/DEVELOPMENT.md#公司容器构建文件)。

## 本地开发

V2 合成 HTTPS 验收使用 [本地 Portal 容器](docs/V2_LOCAL_CONTAINER.md) 核对员工工作站、管理中心与服务接口。
Use the [local Portal container](docs/V2_LOCAL_CONTAINER.md) to verify the employee workspace, management center and APIs in the V2 synthetic HTTPS fixture.

生命周期兼容修复已在公司构建和 SIT 验证：镜像补齐 vmuser=700:700，限定 sudo 为 Portal/SIT 日志初始化命令；`deploy/ops-portal` 入口把平台停止信号转为 Nginx 优雅退出。原始 postStart/preStop、权限拒绝及启动错误传播均在上传前隔离测试通过；共享平台模板、标准镜像设置及 Core 未改。

历史构建记录为 BEE #6 / 1343628，源码与上海 ACR 镜像版本 `318c0a8`：201 项测试、静态构建及上传前验证通过。SIT 发布 1033226 成功，两个新 Pod Ready、重启数 0，复核时持续就绪超过 5 分钟；实际镜像 digest 与 push 回执一致。公司域名、UAC/Core 业务联调与生产 LIVE 尚未验收。完整地址、digest、两包 SHA256 及历史故障证据见 [交付报告](docs/DELIVERY_REPORT.md)。新分支单独编号，原分支 #11 镜像保留，旧 Jenkins 构建记录未恢复。

前提：Node24、pnpm11.19.0，已有固定 Core checkout 和 Go1.27.3/依赖缓存。无需Docker，不连接生产。

```powershell
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend typecheck
pnpm --dir frontend test
pnpm --dir frontend build
python -B -X utf8 tools/check-prototype.py --source '../brand-business-platform/frontend'
pwsh -NoProfile -File tools/start-core-fixture.ps1 -CoreRepository '../ops-core'
# 在新终端传入夹具命令输出的 FIXTURE_MANIFEST
pwsh -NoProfile -File tools/start-portal.ps1 -FixtureManifest '<fixture-manifest.json 路径>'
```

按本机目录调整示例中的相对路径。原型校验也可通过 `PORTAL_PROTOTYPE_SOURCE` 指定原型的 `frontend` 目录，`--source` 优先。Go 工具和缓存路径可按 [工具说明](tools/README.md) 单独配置。

HTTPS入口 https://localhost:19443 。浏览器须信任开发证书；工具不自动添加系统信任、不跳过证书检查。各终端 Ctrl+C 停止本任务服务。

架构事实源：[ops-platform-docs](https://github.com/srinnnn/ops-platform-docs)。项目负责人于 2026-11-12 10:05:33 UTC 授权 Core #34 与 Portal #8 一次性实施，范围为代码、迁移、测试、构建和交付。Core #34 的合并另获授权。该条为当时授权记录；Portal PR #11 已于 2026-11-17 经用户授权合并（main `d87f1118ab5191ef5ee4d70223f0171e4c864098`）。后续 PR 合并仍需单独授权，生产部署及发布未授权。授权见[文档中心 PR #14](https://github.com/srinnnn/ops-platform-docs/pull/14)。

[目标卡](docs/OPS_PORTAL_FRONTEND_V1_CHARTER.md) · [开发](docs/DEVELOPMENT.md) · [API](docs/API_CONTRACT.md) · [状态与依赖](docs/IMPLEMENTATION_STATUS.md)

静态构建的 `frontend/dist` 附带 `THIRD_PARTY_NOTICES.md`。内部正式分发范围待公司负责人确认。最终 Portal V1 包含 Portal #8 的 Core 持久回执，并须通过统一切换验收。

## 操作回执联调

启用后，有效员工可从导航进入「我的操作」，查看、读回并确认本人操作。Core 持久保存状态和确认结果。管理写入与文件上传的启用方式见[开发说明](docs/DEVELOPMENT.md)。本地隔离回执模式基于 Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`。

## 本地工作站预览

员工从 /workspace 进入工作总览，超级管理员从 /admin/cockpit 进入综合驾驶舱。模块及管理旧地址仍可访问。合成预览服务位于 tools/workstation-preview，仅供本地验收。构建 frontend/dist 后，将 dist 目录与预览服务、Windows 启动文件放在同一目录，双击“打开工作站预览”进入角色选择。需本机 Node.js。目标环境沿用原 Core 登录与同源 API。
