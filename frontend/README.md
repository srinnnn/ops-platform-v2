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

V2 源码包含迁移前的构建和发版证据，历史环境地址使用保留示例。公司构建和 SIT 部署参数由相应受控环境注入。

V2 preserves pre-migration build and release evidence with reserved example hostnames. Company builds and SIT deployments receive configuration from their managed environments.

统一前端，基于指定原型迁移，保留 Motion / GSAP / OGL 交互；不含 Portal 后端或数据库。

未登录及身份检查阶段使用星系登录页，通过「公司统一登录」跳转既有 UAC 入口；登录失败可以重试。登录页固定展示 26 个随包提供的品牌 Logo，身份服务不可用时也能显示，不读取受保护品牌目录、不授予品牌权限。登录页与欢迎页保留自动旋转，均不显示右下角暂停、重播按钮或提示文字。登录后的欢迎页继续显示获准读取的品牌 Logo。工作台、工具集、我的操作及管理中台共用暖米色，品牌侧栏与管理侧栏采用同一配色，顶栏随视口展开，窄屏导航换行。

登录后默认进入品牌工作台。左侧单列展示品牌 Logo 和名称，选择品牌后在右侧查看资料和可用应用。可通过工具栏收起或展开目录。点击顶栏宝尊 RSC 一组回到星系欢迎页，再从主按钮进入工作台。品牌工具集在工作台导航中，管理中台只向超级管理员显示。「我的操作」继续由已启用的 Core 回执功能提供。

品牌工作台采用静态浅色底，左侧品牌目录可收起，搜索条件保留。内容区通过面包屑定位品牌与应用，应用按板块平铺。工作台的品牌及应用由 Core 提供。

超级管理员可浏览全部启用品牌，查看品牌主数据并进入品牌管理。普通员工只看自己的授权品牌。搜索由 Core 按名称、官方名称和别名匹配。工作台的应用入口仍要求有效品牌成员关系及 Core 返回的应用操作权限。

- 已实现：Core OIDC入口/会话、授权品牌空间、超级管理员员工/品牌/应用/角色/个人授权、审计统计、文件上传与授权下载、已知资源/执行/入仓编号查询。
- 品牌工作台、品牌工具集和管理中台采用无星点的象牙白工作区。品牌工具集使用原版三张准备卡片、可搜索的品牌筛选器和双行 Logo 墙。管理中台提供分组折叠菜单和当前位置，审计指标和北京时间小时趋势由 Core 汇总提供，最新失败和审计明细各自分页。
- 超级管理员可从品牌管理的“查看应用开通”查看开通配置。从员工管理的“查看成员关系”选定品牌后查看品牌与板块成员状态。
- 超级管理员可在员工管理登记实际 UAC 登录名并查看绑定状态。员工本人首次通过 UAC 登录后，由 Core 完成绑定。[接入与验证记录](docs/PORTAL_EMPLOYEE_UAC_ENROLLMENT.md)
- 待完成范围包括开通及成员修改审批、资源与数仓列表、可信身份映射来源、委托管理员 UI、其他运营看板数据接入（如运行中项目、今日新建任务）、工具包发行与 P1–P4 业务。
- 本地 Core HTTPS 采用合成 OIDC。前端测试、网络联调和浏览器验收结果见本轮交付报告。公司 UAC 尚未验收。

公司构建接入使用根目录 `Jenkinsfile`，源码来自公司 GitLab `rsc-1zu/ops-portal`。BEE #7 / 1342473 已实际通过：Node v24.21.0 / pnpm 11.19.0、TypeScript、26 文件 / 201 项测试、Vite、两包 SHA256 自检和归档。流程显式选择公司 NVM 的已安装 Node 24，缺少固定 pnpm 时仅安装到本 Job 临时目录，不改共享默认工具链。步骤、固定源码和最新结果见 [公司构建目标卡](docs/PORTAL_BEE_BUILD_V1.md)。按用户要求不运行本地生产构建；公司构建成功不代表镜像已推送或部署。

容器构建入口：[Jenkinsfile](Jenkinsfile)、[Dockerfile](Dockerfile)、[镜像检查与推送脚本](tools/bee-build-image.sh)、[Nginx 配置](deploy/nginx.conf)。公司流程在全量测试与静态包归档后，通过 `PORTAL_NGINX_IMAGE` 使用 Harbor 中已核对的固定 digest 构建镜像，按 SIT 的 UID 700 验证未覆盖挂载的原始运行目录，再独立验证只读运行、8080 健康、SPA、资源、SIT 同源 Core API 转发、其他 API 的拒绝响应及优雅退出，随后按公司受控设置 `PORTAL_IMAGE_REPOSITORY` 推送当前源码版本到批准镜像仓库；记录 push 返回的 digest，推送后结束。实际结果见交付报告；流水线不创建 BEE 发布或部署，SIT 重发按明确授权通过 CLI 单独执行。用法见 [公司容器构建说明](docs/DEVELOPMENT.md#公司容器构建文件)。

## 本地开发

V2 合成 HTTPS 验收使用 [本地 Portal 容器](docs/V2_LOCAL_CONTAINER.md) 打开品牌工作台和 P2 选品工作台。
Use the [local Portal container](docs/V2_LOCAL_CONTAINER.md) to open the Portal and P2 workbenches in the V2 synthetic HTTPS fixture.

生命周期兼容修复已在公司构建和 SIT 验证：镜像补齐 vmuser=700:700，限定 sudo 为 Portal/SIT 日志初始化命令；`deploy/ops-portal` 入口把平台停止信号转为 Nginx 优雅退出。原始 postStart/preStop、权限拒绝及启动错误传播均在上传前隔离测试通过；共享平台模板、标准镜像设置及 Core 未改。

最新成功构建为 BEE #6 / 1343628，源码与上海 ACR 镜像版本 `318c0a8`：201 项测试、静态构建及上传前验证通过。SIT 发布 1033226 成功，两个新 Pod Ready、重启数 0，复核时持续就绪超过 5 分钟；实际镜像 digest 与 push 回执一致。公司域名、UAC/Core 业务联调与生产 LIVE 尚未验收。完整地址、digest、两包 SHA256 及历史故障证据见 [交付报告](docs/DELIVERY_REPORT.md)。新分支单独编号，原分支 #11 镜像保留，旧 Jenkins 构建记录未恢复。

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

独立HTTP合成交互实验：`pnpm --dir frontend exec vite --config ../tools/ui-lab/vite.config.mjs`，入口 http://127.0.0.1:19446 。仅用于交互验收，不是认证/业务证据，不进入生产构建。

架构事实源：[ops-platform-docs](https://github.com/srinnnn/ops-platform-docs)。项目负责人于 2026-11-12 10:05:33 UTC 授权 Core #34 与 Portal #8 一次性实施，范围为代码、迁移、测试、构建和交付。Core #34 的合并另获授权。该条为当时授权记录；Portal PR #11 已于 2026-11-17 经用户授权合并（main `d87f1118ab5191ef5ee4d70223f0171e4c864098`）。后续 PR 合并仍需单独授权，生产部署及发布未授权。授权见[文档中心 PR #14](https://github.com/srinnnn/ops-platform-docs/pull/14)。

[目标卡](docs/OPS_PORTAL_FRONTEND_V1_CHARTER.md) · [开发](docs/DEVELOPMENT.md) · [API](docs/API_CONTRACT.md) · [状态与依赖](docs/IMPLEMENTATION_STATUS.md)

静态构建的 `frontend/dist` 附带 `THIRD_PARTY_NOTICES.md`。内部正式分发范围待公司负责人确认。最终 Portal V1 包含 Portal #8 的 Core 持久回执，并须通过统一切换验收。

## 操作回执联调

启用后，有效员工可从导航进入「我的操作」，查看、读回并确认本人操作。Core 持久保存状态和确认结果。管理写入与文件上传的启用方式见[开发说明](docs/DEVELOPMENT.md)。本地隔离回执模式基于 Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`。

## 碧柔复查与任务看板

员工从「品牌工作台 → 碧柔 → P4 复查」上传本期 XLSX 机制表。选择文件即建立任务，网页用当前会话绑定 Core 并将原表交给 Core 保存。在同一任务核对商品及活动规则，点击「确认并开始复查」后才派发，报告和归档进度分别展示。首次接入请在顶部「品牌工具集 → 按品牌找工具 → 碧柔」安装本机执行程序和 Chrome 扩展，按连接码配对后返回复查页。工具集通过 Core 核验当前员工的品牌权限，从 Core 管理的 NAS 提供已发布的安装包。超管从「管理中台 → 使用统计」查看 P1、P4 试点数据。现有 P1 报表流程继续由 P1 负责。

本轮交付 Portal 消费端。已在隔离浏览器用合成接口演练，上海 SIT 等待共享业务容器及 Core 对应接口上线。部署参数和一笔任务的验收步骤见 [开发说明](docs/DEVELOPMENT.md#碧柔复查联调)。

首批试点应用开通并授权后，员工可从各品牌工作台打开 ANF/HCO 活动复查、BAPE 价格核验或碧柔 P1 日报。ANF、HCO 和 BAPE 的复查工作区可以直接打开本品牌工具集。Core 发布并授权后，员工可按品牌下载 P4 Windows 执行程序、ANF/HCO 活动复查本机工具或 BAPE V24 核验工具。

Core 为当前品牌应用开启短期授权后，有执行权限的员工可从待领取任务点「在本机开始复核」。

ANF/HCO、BAPE 的待领取任务可从工作台点击「在本机开始复核」，然后用当前 Portal 会话授权本次任务。员工换电脑后可以按工号权限看同一任务的进度与结果。新电脑需安装对应品牌工具并完成必要的业务后台登录。此功能需配套的 Core 接单授权接口与 Windows 执行程序版本。[跨电脑复查接入说明](docs/DEVELOPMENT.md#跨电脑复查接入)

## 数字工作站节点 1

员工从 /workspace 进入工作总览，超级管理员从 /admin/cockpit 进入综合驾驶舱。模块及管理旧地址仍可访问。合成预览服务位于 tools/workstation-preview，仅供本地验收。构建 frontend/dist 后，将 dist 目录与预览服务、Windows 启动文件放在同一目录，双击“打开工作站预览”进入角色选择。需本机 Node.js。目标环境沿用原 Core 登录与同源 API。
