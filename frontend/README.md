---
document_id: OPS-PORTAL-README-MD
title: "ops-portal"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-12-16
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

# ops-portal

## Chrome 扩展迁移候选 · 2026-12-16

工作站下载页分发[统一 Chrome 扩展](anf-extension/README.md)。设备登记、网站权限和单次任务确认分开。历史 Windows 任务仅保留原入口。

飞书通知本地候选。员工详情可核对和撤销飞书关联，五品牌创建时可搜索、多选和复核上次名单，任务详情可查询投递记录。详见[接口契约](docs/API_CONTRACT.md)。

## 当前工作入口

新版员工工作站从品牌、工作台及应用进入任务。应用执行资格由 Core 裁决，基础版仅显示授权应用和可读取的历史或已排期记录。

“帮助 → 员工机客户端”进入 `/downloads`。该入口与历史品牌工具包分开；上海SIT安装包尚未发布时明确显示待发布，不分发本机模拟安装器。客户端A17a本机安装及隔离Core测试通过，不等于已完成SIT设备绑定、签发或客户端发行。

P1 至 P4 工作台在「全部品牌」下按品牌显示当前可查看的应用。从品牌名称进入单品牌列表后，可按该品牌的权限核对任务入口。

工作总览可按任务编号、执行编号或品牌展示名搜索本人可查的派发记录，保留品牌、应用和状态筛选。

执行记录和执行计划在应用授权刷新后继续可用。原来选择的应用离开授权目录时，页面自动从第一页读取当前仍可查看的应用记录。

员工从「员工数字工作站」选择品牌并办理工作。管理员从「管理中心」进入员工、品牌、授权、审计、文件和其他受控资源管理。原品牌工作台、独立工具集、欢迎页和独立管理详情外框已从 Portal 页面导航移除。历史链接由 Portal 路由处理。

管理中心左栏按已确认原型展示主菜单，「问题处理」在末位。顶栏「管理入口」提供数据字典、品牌管理、应用目录、文件访问、自动化资源及受控数仓，并可直接返回员工工作站。

管理中心的「安全与审计」集中查看审计记录和使用统计。「员工管理」集中管理员工账号、角色模板和员工授权。旧书签会进入对应栏目。

「效率分析」可按品牌、业务域和北京时间筛选，支持近 7、30、90 天及全部保留历史。人工工时、趋势和分操作明细只显示可核验数据。

此次交付仅包含 Portal。Core 和 Functions 沿用各自现行部署，设备接单与授权状态由现有服务裁决。

未登录时，员工通过「公司统一登录」进入工作站。登录页使用本地品牌图标，登录后从 Core 读取可见品牌、已开通应用与员工权限。工作站按品牌展示 P1 至 P4 的授权范围，并提供执行记录、数据字典和使用反馈。

超级管理员可在管理中心维护员工、品牌、应用与授权，办理文件上传和授权下载，查看审计与运行记录。员工 UAC 登记和绑定见[接入与验证记录](docs/PORTAL_EMPLOYEE_UAC_ENROLLMENT.md)。

公司基础平台候选使用根目录 `Jenkinsfile`，按锁文件安装依赖并运行类型检查、测试和前端构建。流程显式选择公司 NVM 的 Node 24，缺少固定 pnpm 时仅安装到本 Job 临时目录。历史 BEE 构建记录见 [公司构建目标卡](docs/PORTAL_BEE_BUILD_V1.md)。

基础平台容器固定使用 [Dockerfile.base](Dockerfile.base) 和 [Core 路由配置](deploy/core-base.location)。[镜像检查脚本](tools/bee-build-base-image.sh) 使用固定 Harbor 底层镜像，以 SIT 的 UID 700 验证启动、静态文件、同源 Core API 转发、历史业务路由拒绝及退出。流水线归档静态包、镜像本地标识和检查结果。上海 ACR 推送和 SIT 部署分别按交付授权执行。

## 本地开发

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

员工从 /workspace 进入工作总览，超级管理员从 /admin/cockpit 进入综合驾驶舱。基础平台通过同源 Core API 登录和处理反馈，可查看授权目录和历史任务。P1–P4 能力按模块单独发布。合成预览服务位于 tools/workstation-preview，仅供本地验收。
