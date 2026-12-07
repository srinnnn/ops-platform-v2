---
document_id: OPS-PORTAL-DOCS-CHANGELOG-MD
title: "变更记录"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-12-06
maintainer: "待用户指定（角色：ops-portal 文档维护负责人）"
applications: "ops-portal"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 变更记录

## 2026-12-06 · 基础平台验收应用接线候选

在原确认版创建任务弹窗接入 Core 明确放行的隔离验收应用，任务详情读回合成结果并处理等待确认。任务与提醒原子提交，操作号在发起前保存；未知结果只读核对，明确未生效先确认原回执并保存本地历史再解除锁定。历史业务入口不开放；本机测试不代表真实品牌执行或 SIT 飞书送达。

## 2026-12-06 · RSC 标志及品牌图片选择

管理中心和员工工作站统一使用欢迎页原有 RSC 图片标志。两处品牌范围选择显示品牌原有图片和名称，保留“全部品牌”、原品牌标识与键盘操作。欢迎首页、业务权限、页面布局及其它操作保持不变。本机类型检查、504项测试及构建通过，12项历史专项仍按原配置跳过；图片加载、选择后范围传递及实际390像素布局已用合成接口核验，此记录不表示已部署SIT。

## 2026-12-06 · A17 确认版页面对齐

恢复员工与管理导航、搜索及快捷操作的确认版字符图标，恢复窄屏完整面包屑、顶栏换行和快捷操作尺寸。工作站不再预留全局滚动条空槽，欢迎首页原样保留。反馈范围选择、管理员所属范围显示及所有服务端权限和回执契约保留。验收使用固定 Demo、UI.md、实际构建产物与本机合成接口，真实 UAC 和 SIT 另验。

## 2026-12-06 · 审计概览专用计数

新版审计概览使用 Core 的管理操作事件和成功权限变更计数。旧 Core 未返回计数时标为暂不可统计，原审计趋势和小时统计继续使用原字段。本机类型检查、管理页与 Core 请求定向测试 70 项通过。

## 2026-12-06 · 员工与审计概览布局

员工概况和审计概览共用双列指标与分隔线布局。用确认版 Demo 与本机产物对照 1366、1440 和 1920 三种桌面宽度，核对分栏、边框、间距及溢出。审计指标继续显示 Core 已提供的统计口径，管理操作事件与权限变更计数待接口提供。

## 2026-12-06 · 员工目录按需编辑

管理中心的员工目录首次打开时只显示新增和编辑入口。选择操作后显示原有员工表单并聚焦名称，取消后清除草稿并返回入口。员工列表失去访问权限时关闭表单。

本机验证覆盖管理与操作回执共 49 项测试、类型检查、生产构建和隔离浏览器交互。员工写入接口、回执及 UAC 读回逻辑沿用现有实现，上海环境待验。

## 2026-12-06 · 工作台布局及本机任务联验

- 修复工作总览在品牌权限加载后偶发重复显示「我的任务」的问题。
- 对齐确认版的工作流页头、模板范围切换与执行计划分区标题，沿用现有读写接口。
- 执行记录用确认版的四个常用筛选呈现，其他状态和应用筛选仍可使用。
- 工作流、执行计划和执行记录按照确认版使用分列行布局。任务详情、真实排期时间和模板授权沿用原有接口。
- 效率分析恢复三项平均耗时横条，使用真实统计并保留缺数状态和独立交付耗时。
- 管理中心将自定义日期放回时间范围旁，保留原日期约束和查询语义。
- 审计常用筛选集中显示，并注明即时筛选与查询后的生效范围。

- 顶栏、侧栏宽度及反馈弹窗和抽屉位置对齐确认版。
- P1–P4 工作台的页头与确认版对齐，创建按钮打开已有的任务申请弹窗并预选工作台，菜单和面包屑仍显示模块编号。四个工作台的应用区、任务区和创建按钮采用确认版列表样式；品牌授权与创建入口保持原有判断。
- 本机隔离构建可以从已确认的创建入口打开既有复查准备表单，先校验当前授权和应用。正式基础构建的专项入口继续保持关闭。

## 2026-12-05 · 自动化机器耗时

效率分析在确认版已有的字段显示有效机器运行耗时合计，沿用品牌、业务域和日期筛选。旧接口缺字段时显示空值。

## 2026-12-05 · 品牌运营和业务运行对齐确认版

- 品牌运营和业务运行恢复确认版的统计字段、图表区域、筛选和下钻。业务数据缺少可信来源时保留原字段并显示空态。派发明细在右侧抽屉从同一次 Core 汇总读取，品牌下钻保留所选日期，分域依据 Core 保存的派发来源。

## 2026-12-05 · 效率分析对齐确认版

- 恢复业务域、品牌、近 30 天及重置等筛选。统计范围交由 Core 核对。总览、单次耗时、趋势、提效贡献和业务操作明细采用原型区块顺序，缺少可信来源时显示空态。

## 2026-12-05 · 对齐已确认的管理中心导航

- 左栏恢复已确认原型的顺序和名称，问题处理在末位。管理工具归入原有顶栏入口，保留访问地址、权限及品牌范围。顶栏提供返回员工工作站的直接入口。
- 员工使用反馈与管理中心问题处理恢复为表格。员工提交和详情使用弹窗，管理员处理在右侧打开。反馈仍由 Core 读取和保存，未知结果保留原先提交内容。
- 创建任务从现有总览、工作台或模板入口打开弹窗。关闭回到原工作区，旧书签仍可打开。应用按当前品牌和工作台重新核权，基础版未发布的业务不可提交。

## 2026-12-05 · 全部品牌工作台应用

P1 至 P4 工作台在「全部品牌」下可查看按品牌分组的授权应用，从品牌进入单品牌列表后继续由 Core 核对任务入口。

## 2026-12-05 · 工作总览搜索

支持按任务编号、执行编号或品牌展示名搜索本人授权派发。跨页保留当前关键词和筛选，清除关键词回到第一页。

## 2026-12-05 · 工作站应用撤权后的列表恢复

执行记录与执行计划在所选应用离开授权目录后自动清除旧应用和分页位置，保留品牌与任务状态，回到当前可见记录的第一页。

## 2026-12-05 · 反馈列表翻页

其他管理员同时处理反馈导致分页失效时，管理中心保留所选状态、重新读取列表，便于继续翻页。

## 2026-12-05 · 从工作流模板进入创建任务

员工可以用有权访问的个人或公司模板带入品牌、工作台和应用。任务入口重新核对应用权限及模板状态，切换范围会清除旧模板选择。

## 2026-12-05 · 管理中心监控与效率数据

系统监控展示当前 Portal 探针、Core 配置、数据库连接池及当前 Core 的最近成功数据库探测时间。效率分析保留自动化耗时与人工工时，区分已接入、无样本和未接入。品牌运营可以按有效或停用状态查看对应的历史派发。

## 2026-12-04 · 工作台应用、创建入口与执行计划

员工按品牌查看四类工作台的可用应用，可按工作台选择任务所属的应用。Core 确认入口可用后才加载对应任务表单。执行计划读取个人已排期记录与已记录的计划时间，未经发布的历史应用保持隔离。

ANF 与 HCO 的活动复核页、ANF 新品排序页进入后直接显示业务内容。设备检查结果显示在复核表单里。

### BAPE 员工工具

价格核验和价格调整从各自工作台获取同一安装程序。采集任务通过 BAPE 专用入口打开，价格比较与调价预览由中台生成。


## 2026-11-25 · 上海 SIT P4 短期授权范围

- 员工有执行权限且任务待领取时，Portal 按当前品牌和应用向 Core 核对短期授权状态。Core 明确返回可用后展示本机执行入口。旧 Core 及未开启范围继续使用已有任务页面和品牌工具集。
- 本地类型检查、静态构建及 284 项前端测试通过。覆盖 ANF/BAPE 可用、HCO 未开启、旧 Core 响应和切换品牌时丢弃迟到响应。

## 2026-11-25 · P4_PORTABLE_REVIEW_SESSIONS_V1 跨电脑复查接单

- ANF/HCO 活动复查及 BAPE 价格核验在原任务详情提供本机执行入口。员工用当前 Portal 会话确认这笔待领取任务，可按原任务编号查看进度。
- TypeScript、Vite 静态构建、32 文件 278 项前端测试通过。EGO 本地浏览器烟测使用合成服务，确认前没有发放请求，确认后仅发出一次，返回同一任务并显示正确的本机协议链接。员工实际试点、Windows 工具唤起及 Core 联验待完成。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1 品牌安装包入口

- 在 ANF、HCO 的品牌工具集中接入活动复查本机工具和 P4 Windows 执行程序。两个活动复查工作区分别链接到所属品牌。BAPE 品牌工具集兼容旧 V24 单项清单，也能展示已发布的 P4 执行程序。
- 类型检查、Vite 构建及 264 项前端测试通过。目录测试覆盖两个活动复查品牌的安装路径、BAPE 新旧目录兼容和跨品牌下载路径拒绝。上海 SIT 员工安装和业务复查待验证。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1

- 在上海 SIT Portal 基线 `ac5b402d` 上接入 ANF/HCO 活动复查、BAPE 价格核验和碧柔 P1 日报。保留员工品牌与板块成员维护、个人授权校验及碧柔 P4 进度页。
- BAPE 价格核验工作区链接到本品牌工具集。V24 目录由 Core 授权后返回，Portal 校验品牌、应用、版本、文件摘要及同源路径后提供下载。上海 SIT 业务验收待执行。
- 类型检查、Vite 构建及 260 项前端测试通过。本地隔离上游验证 P4 和 P1 路径与查询转发、未配置时的 503 响应，以及静态首页和脚本加载。

## 2026-11-24 · EMPLOYEE_MEMBERSHIP_MANAGEMENT

- 超管在「员工管理」和「员工授权」可添加或恢复指定品牌或板块的成员关系。写入沿用 Core 的版本、代次、CSRF、幂等与读回校验。
- 员工授权页按选定应用核对所属板块，品牌和板块成员均有效后才开放个人授权。待核验的写入保留原提交门禁。
- 本地 TypeScript、Vite 构建及 243 项测试通过。隔离浏览器用合成员工验证两层关系按顺序保存和读回后，个人授权按钮可用。上海 SIT 发布和真实权限联验待执行。

## 2026-11-24 · BIORE_REVIEW_WORKSPACE_UI

- 任务详情新增四段执行进度条，随任务详情的六秒轮询更新。等待登录、失败、取消及未知状态显示明确文本，阶段未知时不填充进度。复查结论、千牛与 OMS 采集状态、归档结果继续单独显示。进度条在 1440px 与 390px 本地渲染通过，更新后 246 项测试、类型检查及构建通过。

- 碧柔 P4 复查使用 Portal 浅色工作台样式，准备区与任务列表在宽屏并排、窄屏上下排列。上传控件、助手状态、任务列表反馈及详情和归档操作使用统一样式。
- 本地类型检查、静态构建和 242 项测试通过。隔离数据在 1440px、390px 实测布局，验证读取失败提示和已归档任务的原表、结果包入口。上海 SIT 新版部署及真实业务验收待执行。

## 2026-11-24 · BIORE_CORE_PERSISTENCE_V1

- 碧柔品牌工具集通过 Core 同源接口查看和下载 Windows 助手及 Chrome 插件。目录校验保留品牌、版本、大小、哈希和固定下载路径。任务列表接收不含映射候选的原表摘要，继续校验文件 ID 和摘要。任务详情保持完整工作表校验。
- TypeScript、Vite 生产构建及前端 247 项测试通过。隔离 HTTPS 代理验证 P4 路由关闭时，Portal 仍可通过合成 Core 上游读取目录和下载内容，下载摘要一致。真实 Core、NAS 与上海 SIT 验收待联调及部署。

## 2026-11-24 · BIORE_UPLOAD_TASK_V2

- 员工选择原表时建立可恢复的复查任务、绑定 Core，再提交原表字节。任务链接在确认开始前已生成，可通过同一链接恢复原表和预览。
- 确认开始按同一任务冻结预览，再请求派发。上传、确认或派发的结果未知时，按任务或幂等键查回并续接。旧待创建记录仍可按原键恢复。
- 浏览器按 Core 回执展示原表，区分识别选项的商品行数量和明确行号。
- 并发确认时核对回读的预览标识，避免自动派发另一份预览。TypeScript、Vite 生产构建及前端 245 项测试通过。真实员工浏览器、上海 SIT 与跨副本 NAS 验收待发布后执行。

## 2026-11-24 · BIORE_WEB_REVIEW_V1

- 员工网页支持 XLSX 上传、自动预览、修改范围与规则、确认后绑定及派发，重开网页可恢复上传和任务。结果直接展示分渠道状态、差异、证据和归档回执。
- 顶部品牌工具集的碧柔详情列出 Windows 执行程序与 Chrome 扩展。根据当前权限和真实发行数据提供下载，展示版本、大小、SHA-256 及首次安装配对指引。
- TypeScript、Vite 生产构建及前端全量测试通过。隔离 Chromium 使用合成服务验证真实文件输入、自动预览、一次开始、结果与归档、碧柔工具集。真实员工浏览器、Bee 版本、跨副本 NAS 和上海 SIT 仍待员工验收。

## 2026-11-23 · PORTAL_TOOLS_ADMIN_LAYOUT_V1

品牌工具集改为可搜索、可收起的品牌侧栏与工具准备列表，管理中台增加分组折叠菜单及面包屑，审计指标合并为同一横排。两页移除星点，延续工作台象牙白样式。TypeScript、26 个文件的 211 项测试及宽窄屏本地浏览器交互验证通过。源码以本条所在提交为准，发布由公司流水线执行。[验收记录](PORTAL_WORKBENCH_LAYOUT_V1.md#v2--portal_tools_admin_layout_v1)

## 2026-11-23 · PORTAL_WORKBENCH_LAYOUT_V1

品牌工作台去掉星点，增加可折叠的单列目录和面包屑，应用改为紧凑列表。目录为空时展示账号对应的提示。类型检查及 41 项定向测试通过，已核对本地浏览器操作。[验证记录](PORTAL_WORKBENCH_LAYOUT_V1.md)

## 2026-11-20 · PORTAL_EMPLOYEE_UAC_ENROLLMENT

员工管理支持新增时登记 UAC 登录名、为已有员工补登记、读取首次登录与绑定状态。补登记沿用原系统 ID 和员工版本，冲突提示并保留输入，已登记或已绑定时关闭登记入口。登记后回读状态。当前验证状态见任务卡。

## 2026-11-20 · 欢迎页品牌星场

登录后进入欢迎页时直接显示随星场转动的 26 个品牌 Logo，独立于员工的品牌目录。



## 2026-11-20 · 登录页顶栏

登录页移除顶部菜单栏。左上角只显示可返回首页的宝尊 Logo，星场从视口顶部铺开，中央保留公司登录入口。

## 2026-11-20 · PORTAL_CORE_PROXY_FIX_V1

SIT 增加同源 Core 代理，在公司推送镜像前验证匿名 401、路径及查询参数。Portal 容器直连 Core 的 401 已由终端实测。
公司构建 #8 的 204 项测试通过，发布单 1033855 成功。SIT 域名匿名访问返回 Core 401，登录按钮已实测跳至公司 UAC 页面。

## 2026-11-20 · PORTAL_LOGIN_BRAND_FIX_V1

- 实测源码 `1a8d5012a738294bc60c4df25677758e1facecb1`：BEE #7 / 1344357 SUCCESS，镜像推送上海 ACR；SIT 1033788 发布成功，两个副本 Ready / 0 重启。实际域名确认 26 个 Logo、无工具栏及自动旋转；HTTP 503 仍在，不宣称 UAC/Core 联调完成。产物摘要见 DELIVERY_REPORT。
- 登录页固定使用已有 26 个品牌展示素材，匿名、身份检查中及服务错误均能显示，不请求受保护品牌目录。已登录欢迎页仍遵循 Core 目录。
- 登录页与欢迎页共同删除右下角暂停、重播按钮和“拖动星场”文字；保留自动旋转、拖动、键盘及减少动态效果。
- 新增 3 个回归用例先失败（0 个 Logo），修复后全量 26 文件 / 204 项测试及 TypeScript 通过；导航测试改为等待认证后的入口，防止将匿名素材误判为目录加载完成。
- Ego 开发预览确认 26 项资源 HTTP 200、自动旋转、减少动态效果静止、390 CSS 像素窄屏无横向溢出；不代表公司 UAC 联调通过。
- README、ARCHITECTURE、API_CONTRACT、DEVELOPMENT 与目标卡同步；DATABASE=DOCS_NO_CHANGE（无数据结构变更）。未本地生产构建；公司构建与 SIT 更新结果另记。

## 2026-11-19 · PORTAL_BEE_BUILD_V1（生命周期适配及 SIT 成功）

- 公司 #4 复现旧镜像 UID 700 未注册及缺少 vmuser；#5 核对公司基础镜像。Dockerfile 创建 vmuser=700:700，新增仅允许 Portal/SIT 固定日志初始化命令的 sudoers，并通过 visudo 检查。
- 新增 `deploy/ops-portal` PID 1 入口，转发平台 TERM 为 Nginx QUIT，等待退出并传播失败；构建上下文纳入入口和权限文件。正常 Jenkins 流程恢复，上传前增加原始钩子、越界拒绝和启动错误测试，不增加上传后镜像检查。
- 实测源码 `318c0a8ca01730aaa24219ddb5cea8860044cf32`，公司 #6 / 1343628 SUCCESS，201 项测试、TypeScript、Vite、静态文件与容器回归通过；镜像推送上海 ACR 成功。
- CLI 发布 SIT 1033226 成功；两个副本 Ready 持续超过 5 分钟、重启数 0，实际 digest 匹配，事件无钩子失败。平台原钩子、标准镜像设置、Core 均未改；无需生命周期配置变更工单。
- README、ARCHITECTURE、DEVELOPMENT、目标卡及交付报告更新；API_CONTRACT / DATABASE=DOCS_NO_CHANGE。未本地生产构建，业务域名/UAC/Core 联调及生产 LIVE 未验收。

## 2026-11-19 · PORTAL_BEE_BUILD_V1（SIT 启动修复）

- Dockerfile 默认 UID/GID 从 101:101 改为 700:700，适配 SIT 的 runAsUser=700；Nginx PID 和临时目录统一为 UID 700 所有的 `/tmp/portal-nginx`，构建校验后清除 PID 残留。日志沿用 stdout/stderr，SIGQUIT 停止。
- 上传前回归先使用 UID 700 / GID 0、无覆盖挂载的镜像文件系统，再独立验证只读根与专用临时目录；两种模式均检查健康和正常停止。修复原测试挂载整个 `/tmp` 导致未覆盖实际权限问题的缺口。
- 实测公司 BEE #3 / 1343430 SUCCESS，源码 `76c2bfa0b9041637f1a03a834768a8fce2d5ee80`，201 项测试、TypeScript、Vite、22 静态文件、UID 700 原目录/只读模式及优雅停止通过，上海镜像推送成功。上传后未独立检测。
- CLI 重发 SIT 1033028 失败：新镜像拉取成功，无原 PID 权限报错；平台仍因 FailedPostStartHook 终止容器，lastState exitCode=0 / Completed，两个新 Pod 未 Ready。保留现场，生命周期配置待运维处理，不宣称部署成功。
- BEE 页面说明“标准镜像”为多个环境共用同一镜像，纠正将其视为钩子开关的错误判断；工单 2997475 已读回用户撤回，standard_image=true 不变。
- 未更改前端、API、数据及公司公共模板；API_CONTRACT / DATABASE=DOCS_NO_CHANGE。README、ARCHITECTURE、DEVELOPMENT、目标卡和交付报告同步；本地不执行生产构建。

## 2026-11-19 · PORTAL_BEE_BUILD_V1（上海 ACR 与 CLI 构建）

- 按用户要求，将 Portal 镜像目标切换为 `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal`，tag 使用源码 SHA 前 7 位，与 Core / BEE 标准版本一致；完整 SHA 仍记录在 OCI revision 与归档。
- 保留公司 Harbor Nginx 固定底座及上传前测试，不增加上传后检测，不部署。bee CLI 实际触发 #2 / ID 1343365，源码 `bd7ad8ab61a0f8924a009536ac1a8062c2bc3661`，slave-node211，SUCCESS：26 文件 / 201 项、TypeScript、Vite、22 静态文件和上传前运行验证通过。
- 上海镜像 `bd7ad8a` 推送成功，digest `sha256:7d71349eab4fd2bd1a4e33f93e1dd2e14fa1450e18df7915e6a9f302db7c4b90`；完整源码与两包 SHA256、日志和 CLI 构建状态绑定到交付报告。最终文档提交不冒充镜像实测源码。
- README、ARCHITECTURE、DEVELOPMENT、目标卡同步；API_CONTRACT / DATABASE 无变化。本地不执行生产构建。

## 2026-11-19 · PORTAL_BEE_BUILD_V1（新分支重新构建）

- 按用户授权在 `build/portal-bee-static-build` 重新执行公司 BEE #1 / 1342700，源码 `fc065f4390264f0ea1de9562f69833534b0b3107`，slave-node213，SUCCESS。TypeScript、26 文件 / 201 项、Vite、22 个静态文件及上传前容器验证通过。
- Harbor 独立 tag `fc065f4390264f0ea1de9562f69833534b0b3107-bee1` 推送成功，digest `sha256:f6d4a743b7639ff877ad6c5ccd303af1a83b6b0dfeaf0a140eef126537468faf`；上传后未检测、未部署。旧 #11 镜像保留，旧 Jenkins 历史未恢复。
- 本轮只更新 README、目标卡、交付报告和本记录；业务代码、Jenkinsfile、Dockerfile、依赖及分支配置不变。ARCHITECTURE / API_CONTRACT / DATABASE / DEVELOPMENT 为 DOCS_NO_CHANGE，无对应实现或用法变化；文档提交不替代本次镜像实测源码。

## 2026-11-18 · PORTAL_BEE_BUILD_V1（Harbor 镜像增量）

- 分支更名收尾：双远端已移除原构建分支、保留 `build/portal-bee-static-build`，公司默认分支及原保护权限迁移完成；Draft PR #15 接替已关闭未合并的 #13。BEE 分支规则工单 2996933 仍待 PM 审批，尚未生效；不重新构建、不作上传后检测。此次仅补充真实交付记录，不重跑前端测试。
- BEE #11 / 1342535、源码 `2c3f72162de3856700cc73a0196562da957410ba` SUCCESS：26 文件 / 201 项、TypeScript、Vite、22 文件、Docker 构建与上传前检查通过；Harbor push digest 为 `sha256:525512a773286a5c7d612e12bad0b6a642554d2a4ea88b6425f370e7139abdc6`。按用户要求未执行上传后的 pull/检测、未部署。
- 用户要求分支名去掉工具前缀，改为 `build/portal-bee-static-build`，同步 Jenkinsfile/脚本约束及文档。前端树、Dockerfile、Nginx 和依赖不变，不因名称调整重新生成镜像或覆盖 #11。
- 根据 #10 实际 Harbor 元数据固定 `ic/nginx:1.29.1` digest，替换临时环境探测为 `bee-build-image.sh`：只读非 root 容器、全部静态字节核对、健康/SPA/资源/API 路径检查通过后，推送唯一源码/构建号 tag；按用户最新指令移除上传后的 pull/检测，仅记录 push digest。Dockerfile 加 OCI source/revision，健康命令使用该运行底座的 curl。此增量待 BEE 验证；README、ARCHITECTURE、DEVELOPMENT 同步，API_CONTRACT/DATABASE 无变更。
- #9 / ID 1342520、源码 `28136b092691507e0284881d8bc15103737e5a7c` SUCCESS：公司公共 Harbor 查询找到 `ic/nginx`（19 个 artifact）；base-norm 为 Alpine 3.11.6。26 文件 / 201 项、TypeScript、Vite 和归档通过。继续读取该 Nginx 仓库的实际 tag/digest，不猜基础镜像版本；尚未推送 Portal 镜像。
- 用户授权完整公司构建与 Harbor 推送；在现有分支补充固定 base-norm digest 的只读 Nginx 运行能力探测与公司缓存镜像查询。生产部署及 LIVE 仍未授权。
- 当前为环境核验准备，镜像构建/推送结果待 BEE 实测。API_CONTRACT、DATABASE、README、ARCHITECTURE、DEVELOPMENT 暂无变化：此探测不改变应用接口、数据及最终运行配置；正式运行阶段确定后再更新受影响文档。
- #8 / ID 1342503、源码 `030e16f85418d28ede8622b3ede5d66d9e53a67e`：slave-node214 拉取固定 base-norm 成功，PATH/常用位置没有返回 nginx，仅找到 wget/curl；没有返回缓存公司 nginx 镜像。类型检查完成，测试中被“小蜜蜂”终止，最终 ABORTED，不计全量测试通过。保存原始日志后继续限定范围的公共 Harbor 镜像搜索与 OS/包管理器只读调查，不修改公司源或共享主机。

## 2026-11-18 · PORTAL_BEE_BUILD_V1（同步定版 main）

- 最终 #7 / ID 1342473，源码 `a8249b8c938370689f3c7b960b917bd2c710ae9b`：公司 Node v24.21.0 / pnpm 11.19.0、26 文件 / 201 项测试、TypeScript、Vite、22 个静态文件及两包摘要自检/归档全部通过。SHA256 和证据路径见 DELIVERY_REPORT；工具链阻塞已解除。无本地生产构建、镜像推送或部署，运行与发布验收仍未完成；下面保留前序过程。
- 用户授权后合并 PR #14，main 固定为 `a30b1d3cef3c22a584f978ab2bfaf07a755c748a`；同步到既有 BEE 构建分支，保留两条分支的文档历史。
- 前端实现和构建流水线分别沿用已验版本，无新增业务或流水线逻辑；验证前端树与 main 一致、差异和凭据检查。公司测试及打包待本轮 BEE 执行，不继承本地 201 项测试作为公司结果。
- 公司 #2 / ID 1342376：源码 cb6d726 checkout 成功；slave-node216 缺少 pnpm，后续类型检查、测试、打包与归档跳过。用户提供 base-norm:v0.1 后增加隔离的镜像工具链探测，不改运行镜像或部署配置；实际结果另行归档。
- 公司镜像探测 #3 / ID 1342413 在 slave-node212 确认 Docker 26.1.3 与 Harbor 拉取成功；因新增摘要输出的 join 模板类型不兼容而停止，容器内工具尚未检查。修正为直接输出摘要字段后继续验证；不将诊断语句错误归因于镜像不可用。
- 公司 #4 / ID 1342414，源码 `6803988762a60eb49ef9dce7292e55d90634a382`：base-norm:v0.1 拉取及容器启动成功，PATH 中 node/pnpm/npm/corepack 均 NOT_FOUND；宿主预检仍缺 pnpm，后续测试和打包均跳过，没有公司产物。结果与镜像 digest 记入目标卡和 DELIVERY_REPORT。
- 探测完成后移除临时阶段，Jenkinsfile 恢复到 `cb6d726` 的原构建流程；前端仍与已合并 main 一致。保留失败记录，等待公司批准的前端工具链，不重复触发相同失败构建、不进行本地生产构建或部署。
- 用户要求参考 Core 后，#5 / ID 1342440 在公司节点发现 NVM 入口；新增显式选择公司已安装 Node 24 的步骤，后续所有阶段继承该 bin 路径。精确 pnpm 11.19.0 缺失时仅安装到 Job 临时目录，保留公司 npm 源配置与项目锁文件；不改共享默认版本或 Core。公司执行结果待新构建验证。
- #6 / ID 1342461、源码 `8aec6d30e72e1b17d7fc74821937839e1808eeb1` 在 slave-node210 实际 SUCCESS：Node v24.21.0、pnpm 11.19.0，26 文件 / 201 项、TypeScript、Vite、两包归档通过。BEE 工作空间查看接口返回“workspace已被清理，请重新构建”；归档阶段补充 SHA256 自检及日志输出，避免摘要取证依赖临时工作空间。没有镜像推送或部署。

## 2026-11-18 · PORTAL_LOGO_STARLIGHT_V1

- 用户明确回复“可以按照这个定版”，视觉验收状态更新为 ACCEPTED_BY_USER，锁定实现提交 `c21e2bfae6eb7bcf42decf0c601bd6a7c92a8e5d`。本次仅更新目标卡、交付报告及本记录，未修改前端、依赖或配置；复用既有 201 项测试与 TypeScript 证据，未重跑。独立 PR 审核仍待完成。
- 品牌目录 Logo 槽由 47×32 增至 94×50 CSS px，名称由 15px 缩至 13px，保持图片原始比例、完整品牌名及单列选择方式。
- 工作区复用欢迎页 galaxy.js 的粒子分布与轨道，采用象牙白主题；按“旋转仍慢、避免灰尘感”的后续反馈，将周期从 1440 秒调整为 300 秒，移除静止背景点及细碎暗点，仅显示较清晰的稀疏子集，加白色中心与少量星芒。欢迎页默认粒子、32 秒周期和交互不变。
- 工作台功能面板、空状态、工具轮播墙及相关选择态统一象牙白、珍珠灰及灰蓝点缀，去掉原绿色大色块。工作区绘制上限 20 fps，后台及欢迎页暂停，减少动态效果时静止，卸载清理帧请求与监听。
- 最终前端全量 26 文件 / 201 项、TypeScript 通过，含 6 项同源粒子、慢转、暂停、清理、减少动态效果及欢迎页回归测试。195 项为第一版，198 项为已撤回的视觉迭代，不代表用户接受该设计。jsdom 既有 Canvas 警告保留。
- 最终 Ego 合成预览实测约 1.22°/秒，工作台 1184×872 无横向溢出；减少动态效果角度保持不变。上一轮 1440/866/390px、工具集及欢迎页的证据作为历史回归保留，不声称本次重跑。状态为 MOCK_ONLY，用户已确认本轮视觉定版，真实 Core/SIT/UAC 仍未执行。
- 按用户要求未执行本地生产构建，不生成发布包，不触发 BEE，不合并或部署。无 Core、权限、品牌主数据或 Logo 素材变化。

## 2026-11-17 · PORTAL_BEE_BUILD_V1（补交 Dockerfile）

- 按用户要求新增根 Dockerfile、.dockerignore 和 deploy/nginx.conf；公司批准的 Nginx Alpine 镜像通过 NGINX_IMAGE 显式传入，静态资源来自 Jenkins 的 frontend/dist。
- 非 root 101:101、8080、静态健康路径、SPA 刷新与缓存规则已配置；API 仍由公司入口路由，误入静态容器返回 503，不新增网关或修改 Core。
- Jenkins 保留原 VM gzip 包，另归档容器构建上下文，并记录两包 SHA256 与配置摘要。新增流程未在 BEE 执行。
- 本轮仅静态检查及合成归档验证；无本地生产构建、真实镜像构建或部署。首轮 BEE 工具链阻塞未解除，不能继承历史前端测试或将文件 ZIP 当成发布候选。
- README、ARCHITECTURE、DEVELOPMENT、目标卡及 DELIVERY_REPORT 同步；API_CONTRACT/DATABASE 无变化。

## 2026-11-17 · PORTAL_BEE_BUILD_V1（公司构建已执行，工具链阻塞）

- 参考用户提供的公司前端静态 VM 模板，新增根 Jenkinsfile：保留 pnpm 锁文件，在公司节点执行类型检查、测试、构建和按源码/构建编号归档。
- 不复制 Java/Spring 流程、邮件通知、删除锁文件或发布动作；不运行本地生产构建。
- Ego 实读公司仓库为空、BEE 无分支/无构建。原 Git HTTPS 认证拒绝、SSH 22 超时；经用户授权创建项目级短期 write_repository Token，存入本机凭据管理器后，HTTPS ls-remote 成功。公司构建 NOT_RUN；后续须记录实际公司执行结果。
- 静态检查：3 段 Shell 的 bash -n、git diff --check、变更文件 Secret 模式检查通过；尚不能证明 Jenkins 运行通过。
- 后续实测：`8110362e0df61f94bf2f717cf07bf83e847a70bb` 推送公司 GitLab/GitHub 并回读一致，Draft PR #13；BEE 分支规则由 master 更新为 master|codex/portal-bee-static-build 后识别分支。#1 / ID 1341470 已执行，checkout PASS，预检找到 node_10 路径但未找到 pnpm，FAIL_ENVIRONMENT。依赖安装、测试、TypeScript、Vite 和归档全部跳过，无产物哈希；未合并、未部署。浏览器任务被用户结束后停止页面操作。

## 2026-11-17 · PORTAL_INSTRUCTIONS_FIXTURE_SYNC_V1

- AGENTS 按用户要求更新为 software-delivery-control 1.6.4，将 BASELINE、PR #2 待审及无实现结论标记为历史，登记 PR #11 已合并基线。
- Core 夹具启动脚本、HTTPS 探针和当前使用说明统一固定 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`；保留历史证据及其旧 SHA。
- 新依赖离线构建通过；前端 25 文件 / 195 项测试、TypeScript、Vite 构建通过。干净提交 `ec64d44` 的基线 79 次、回执 53 次 HTTPS 请求全部通过，结果见交付报告。无业务/UI/API/权限修改。

## 2026-11-16 · PORTAL_UNIFIED_SURFACE_LOGIN_V1

- 顶栏采用全宽网格，品牌与账号分别靠左右边缘，1100px 以下导航换行；欢迎与工作页面共用布局规则。
- 品牌侧栏和管理侧栏复用暖色透明背景与选中色；移除旧深色管理侧栏及其延伸阴影，使背景连续。
- 登录、身份检查及失败重试复用星系欢迎场景。原 UAC 路径、会话和回调不变；匿名不读取品牌目录。修复浏览器实测发现的深色场景错误提示对比度。
- 前端 25 文件 / 195 项通过，TypeScript 通过，Vite 生产构建通过（保留既有分块大小警告）。Ego 合成演示验证与构建哈希见本轮 DELIVERY_REPORT；不代表真实 UAC / SIT / LIVE 验收。

## 2026-11-16 · PORTAL_BROWSER_COMMENTS_8

1. 品牌工作台固定为左侧单列 Logo/名称、右侧内容，选择品牌前后不再切换目录布局；与管理页复用 250px 侧栏宽度。小屏上下排列且目录独立滚动。
2. 首页以两个椭圆轨道显示品牌 Logo，位置与星系旋转、拖动共用状态；移除长文字占位与底板，保留暂停、键盘、减少动态效果和离场动画。
3. 补齐当前 26 品牌的真实 Logo。PNS=Pas Normal Studios、华润零售=华润万家由用户确认；博世使用 Bosch。素材仅负责显示，目录、别名搜索、状态及权限继续由 Core 决定。来源与 SHA256 归档于 `frontend/src/assets/brands/README.md`。
4. 工具三卡依次为使用指南、运营客户端、Chrome 扩展。
5. 面向运营的导航与页面统一为「我的操作」，调整状态文案；本人回执协议、UNKNOWN 判定、核验及写入保护逻辑未改。
6. 管理页沿用工作区暖米色背景与面板，移除侧栏重复的「管理中台」标题。

25 个文件、193 项前端测试通过；TypeScript 和启用回执双开关的 Vite 构建通过。Ego 在本机合成演示核对 26 个目录 Logo、26 个轮播 Logo、26 个星系 Logo，以及旋转/暂停/键盘/减少动态效果、选择前后布局、工具顺序、文案、管理页配色和 390/1281/2400 CSS 像素响应式布局。状态为 MOCK_ONLY，不是目标 SIT 或真实 Core 浏览器联调。静态包 24 文件，哈希见交付报告。保留已有 Vite 主分块大小警告。

## 2026-11-16 · PORTAL_EGO_REVIEW_1_TO_7

1. 操作回执沿用工作区配色和对齐方式，区分待核验与近期记录。
2. 品牌工作台未选品牌时展示整幅目录，返回时在当前登录身份内恢复搜索与上次选择。
3. 品牌工具集根据可用工具展示入口。无工具包的品牌显示单一状态。
4. 品牌轮播按窗宽计算卡片尺寸。素材不足时显示完整品牌名。
5. 审计页统一标题、北京时间和状态文案，提供可读数的小时趋势及品牌、员工、应用名称建议。品牌主表可按需展开编号。
6. 本地预览读取 Core 候选品牌文件，响应别名与审计筛选，提供两类合成回执。预览仅绑定回环地址并拒绝写入。
7. 首页星场按当前身份读取 Core 全部分页，展示全部可见的启用品牌。

TypeScript、25 个测试文件共 193 项和 Vite 构建通过。Ego 在隔离演示中核对了 26 个品牌及审计筛选。26 个品牌中已有 7 个 Logo，其余使用全名。公司环境和 SIT 本轮未验证。

## 2026-11-16 · PORTAL_WORKSPACE_LAYOUT

工作台与工具集改用暖雾背景和随窗口变化的内容宽度。工作台目录独立滚动，右侧只列有可用应用的板块，无应用时集中提示。工作台和工具集共用品牌 Logo 匹配，无素材时显示短标识。管理中台改用左侧导航和浅色看板，审计指标与趋势置于筛选和明细之前。Core 契约与授权规则沿用现有实现。前端全量 25 文件、192 项测试及 TypeScript 通过，本机合成界面用于布局验收。

## 2026-11-16 · PORTAL_BRAND_DIRECTORY_SUPERADMIN_ADAPTATION_V1

工作台按身份读取品牌目录，复用 Core 分页和名称、别名搜索。超管可浏览全部启用品牌及主数据。工作台应用入口继续校验 Core 权限，并要求超管拥有有效品牌成员关系。账号切换及 401/403 清理工作台状态。

Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 的隔离 HTTPS 验证通过 32 次请求，工作台组件通过两项连接同一 Core 的集成测试。Chrome DevTools 导航受本地证书信任阻断。前端回归与构建见交付报告。

## 2026-11-13 · OPS_PORTAL_AUDIT_DASHBOARD_CONSUMER_V1

Portal PR #9 接入已冻结的 Core 审计汇总和按发生时间倒序的明细。三项总量及 24 小时趋势使用服务端快照，最新失败与普通明细分别分页。标签页隐藏、恢复和受保护请求返回 401/403 时清除旧结果与分页状态。

185 项前端测试及类型检查通过。基于 Core 合并提交 `138792565819ffdd4f7844e5dde9a0496892efa4` 的隔离 SQLite、合成 OIDC 和 Portal HTTPS 代理探针通过 25 次请求，覆盖汇总、权限、Cursor 重试与失效及旧接口兼容。目标 SIT、生产发布和 LIVE 未执行。

## 2026-11-13 · OPS_PORTAL_SPACE_UI_V2

以 Portal main `5337bfd` 为基线，接入已确认的星系欢迎页、雾蓝螺旋背景、品牌搜索、工具集三个板块和可暂停的双轨品牌轮播。管理中台保留超管限制、现有表单和回执入口，按当前加载的审计事件计算北京时间当天趋势。运行中项目、今日新建任务与工具发行仍待对应契约。

类型检查、180 项前端测试与静态构建通过。隔离浏览器使用合成 API 验证星系旋转、暂停、跳转、品牌搜索、工具轮播、审计图和四种宽度。真实 Core 使用合成身份与独立 SQLite。浏览器 HTTPS 证书未被当前浏览器信任，未将合成 UI 验证记为真实 Core 浏览器集成或生产验收。

## 2026-11-05 · V1.0 文档基线
新增 AGENTS、README、应用技术文档和 .gitignore。无业务代码、数据库变更或部署。验证记录见初始化交付报告。

## 2026-11-05 · OPS_PLATFORM_GOVERNANCE_REMEDIATION_V1（待 PR 审核）
补齐全局 AGENTS 完整正文的八步必读链、Private 读取失败阻断和阶段/授权核对；同步 README。无业务代码、无部署、无项目阶段提升，文档仍为 DRAFT。另修正前端无直接业务数据库的描述。

## 2026-11-09 · OPS_PLATFORM_GOVERNANCE_ALIGNMENT_V2（PR #1 修订，待复审）
修正 AGENTS、README 和应用架构的当前权威引用为文档中心 main 上 V1.1 正式规划；按索引同步 BASELINE / CONFIRMED_BY_USER，DEVELOPMENT 和 RELEASE 仍 NOT_GRANTED；保留八步实读链及全局 Skill 门禁、Private fail-closed、API 消费者兼容与数据库边界。文档中心与 PR #2 只读，未开发业务或合并 PR。验证结果在本 PR #1 本轮静态检查记录中登记；文档静态 PASS 不代表业务 T1-T4 运行测试 PASS。

本轮实际验证：统一文档静态检查 686 项 PASS，包含六仓历史问题复现、V1.1 main 目标/锚点实读核对、阶段/授权一致性、八步链、修改范围与敏感特征检查；增量及完整 PR diff 的 git diff --check 均 PASS。业务 T1-T4 运行测试未执行，部署/LIVE 未开始；此结果不代表最终 ChatGPT 复审通过。

## 2026-11-06 · OPS_PLATFORM_V1_1_FULL_ARCHITECTURE_ALIGNMENT（文档候选）

将当前架构与治理阅读引用指向文档中心 V1.1 候选，登记用户“全部代码未开发”的真实现状及协议未冻结/阶段待确认；补充本应用 Runtime/资源/业务职责边界和实现前置。未复制全局架构/Skill，未修改 ADR、业务代码、数据库或部署；业务实现 NOT_STARTED，T1-T4 NOT_TESTED。
验证：Python 标准库静态检查 PASS（7 份 Markdown 元数据、42 项相对/候选路径及锚点）；git diff --check PASS，仅修改 Markdown。候选链接按本地文档中心内容核验，远端存在性由主 agent 推送后单独回读。未运行应用或业务测试，文档检查不能替代集成或 LIVE。提交与 PR 由主 agent 完成后绑定交付记录。

## 2026-11-06 · BASELINE 与执行协议方向澄清

用户明确当前阶段为 BASELINE：先评审并冻结契约，再决定开发范围；采用 V1.1 正文 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER 与 payload_ref。更新当前入口、API 和开发说明中的过时阶段/枚举待裁决表述；细化 schema 仍为 DRAFT / NOT_FROZEN，未授予 DEVELOPMENT 或发布权限。历史治理和先前本轮条目保留。无业务实现、ADR、数据库或部署变更；T1-T4 仍 NOT_TESTED。验证：21份 Markdown（本仓7份）元数据检查 PASS；本仓 42 项相对/候选路径与锚点检查 PASS；git diff --check PASS；历史 CHANGELOG 原条目保留检查 PASS；当前状态过时表述检查 PASS。候选链接按本地文档中心核对，不冒充远端验证。


## 2026-11-06 · Envelope 有限冻结状态同步

按用户批准同步协议1.1-draft.1的 Envelope 结构有限冻结，引用中央唯一冻结记录、Owner 登记、消费者确认矩阵及剩余门禁。ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH/LEASE/DATABASE/B2_SECURITY=PENDING；CONSUMER_CONFIRMATION=PENDING。岗位已指定，实际姓名 OWNER_UNCONFIRMED，未代替任何负责人或消费者签署。保留历史条目，未改已审核协议文件或扩展冻结至 ARM 新 API/运行语义；当前 BASELINE，无业务开发、ADR、数据库或部署变更，T1-T4 仍 NOT_TESTED。

验证：本仓7份Markdown元数据、56项相对/中央候选路径及锚点检查PASS；git diff --check PASS；历史CHANGELOG原条目保留检查PASS；原已审协议文件SHA256仍为271ee042688d391745decb15b270e60ddae3576e637ccbdc1ddc3b4c55e46feb。候选路径仅按本地文档中心核验，远端回读另报。

## 2026-11-09 · OPS_PLATFORM_V11_PR2_REBASE_ALIGNMENT（待独立复审）

将 PR #2 的三个 V1.1 独有提交 rebase 到已合并 PR #1 的最新 main；保留原治理规则、八步实读链、Skill 1.6.3 门禁和全部历史记录，冲突按文件保留当前治理正文并接续 V1.1 专项内容。中央引用统一使用已合并的文档中心 main，纠正旧候选分支和未合并叙述；上列 2026-11-06 记录为当时历史状态，不作为当前阶段或批准结论。当前 BASELINE / CONFIRMED_BY_USER，DEVELOPMENT / RELEASE 均 NOT_GRANTED；有限 Envelope 结构冻结不等于完整运行契约、安全或生产批准。未变更业务代码、接口字段或实现、数据库、SSO、ADR 状态、部署、main 或原治理分支。

本轮验证：逐文件完整 diff 审查、文档元数据与中央 main 路径/锚点静态检查、敏感特征检查及 git diff --check 通过；原 CORE 契约正文（如适用）、main 治理正文和历史 CHANGELOG 已核对保留。仅为文档验证，T1-T4 业务运行测试 NOT_TESTED；LOCAL_BUILD=NOT_STARTED，RELEASE_CANDIDATE=NOT_CREATED，PRODUCTION_DEPLOYED/LIVE=NOT_RUN。推送、远端 SHA 回读和 PR 描述由主任务统一执行后单独报告，不将本地 commit 当远端完成。


## 2026-11-09 · OPS_PORTAL_FRONTEND_V1（阶段实现，待独立审核）

根据本会话用户明确实施指令，新增Portal前端工程、Core同源API/会话、授权品牌空间、超级管理员公共管理页面、文件上传/下载与已知执行/入仓状态查询。固定原型104文件SHA256清单，保留原有动效组件/CSS和测试；旧App导航测试改为Core契约，未迁移密码体系或原型Python后端。新增隔离真实Core+合成OIDC工具和独立UI实验入口。未修改Core/P1-P4/文档中心、未连接生产。

已执行typecheck、全量前端测试与构建；最终数量/源码/hash在交付证据绑定，不以早期测试替代最终版本。网络探针31请求通过；公司身份、数据库、NAS、数仓、Worker/B2未验。浏览器HTTPS证书不受信任且Ego截图超时，相关UI证据仍有缺口，不创建正式候选或完整完成结论。独立复审发现写入成功后读回失败可重复提交问题，修复与回归结果按最终报告记录。

提交SHA以本条所在commit及外部closeout记录绑定；推送状态单独回读。M5看板/发行、P1-P4及缺契约页面均未完成。

## 2026-11-09 · OPS_PORTAL_FRONTEND_REMEDIATION_V1（待ChatGPT独立审核）

从8a2d9f67独立分支整改：品牌目录和当前品牌授权拆分请求状态，员工/品牌切换立即隔离旧内容，取消与scope/序号拒绝迟到响应；错误不再被另一异步请求覆盖。ApiError严格消费服务端retryable并保留status、脱敏code/request_id、outcome，拒绝任意message；JSON解析错误的响应头request ID也统一脱敏。不增加自动重试，UNKNOWN写入继续锁定。

先新增测试复现品牌3失败、错误适配4失败；修复后全量19文件104测试PASS（API24/Auth4/品牌15/管理13），TypeScript和生产构建PASS。104份原型源与12关键动效校验PASS；无CSS、主题、响应式组件或依赖锁变更，仅新增必要独立状态提示。完整浏览器动效/公司身份未重验。

工具固定Core0254aeca源码归档，扩展真实HTTPS合成探针至47请求，核对目录/授权/审计/统计/文件；修正测试夹具旧file.view为Core实际file.metadata.read，保留初次403证据。未修改Core；未消费其工作区未提交内容。交叉代码审查未发现本轮新增P0/P1；最终源码/包hash/远端SHA/PR见外部交付记录。保留主包体积及依赖指令警告，不创建正式候选、不合并、不部署、不执行LIVE。缺失开通/成员读取及原有M5/P1-P4门禁继续开放。README/DATABASE/通用DEVELOPMENT流程无变化，未为其虚写实现。

## 2026-11-11 · OPS_PORTAL_MANAGEMENT_READ_INTEGRATION_V1

按批准的 V1.1 契约接入三个管理读取。品牌管理可查看开通与全局应用状态，员工管理可按品牌查看品牌和板块成员、关系版本与有效性。目录与关系请求独立处理。错误 Cursor 回到首页，已发出的 Cursor 即使有迟到回调也无法再次提交。业务修改等待对应 PUT 正式批准。

验证结果为 23 文件、141 前端测试 PASS，TypeScript 与生产构建 PASS。固定 Core `f1c51175a0c5a75b1701a0b9f6ca7d43f0ec6b99` 的合成 HTTPS 探针 63 请求 PASS，含三读取、权限拒绝、缺行和旧 epoch、跨范围及重复 Cursor。104 原型源文件和 12 关键动效通过哈希校验。浏览器动态对照未运行，既有构建分块警告保留。无 Portal 数据库变更。

## 2026-11-11 · OPS_PORTAL_PATH_PORTABILITY_V1

原型基线移除工作站路径，校验器接受 `--source` 和 `PORTAL_PROTOTYPE_SOURCE`。目录缺失或基线不完整时明确失败。Core 夹具支持自选仓库、工具、产物和两类缓存路径，HTTPS 探针使用同一运行目录中的证据路径。依赖继续固定到 `f1c51175a0c5a75b1701a0b9f6ca7d43f0ec6b99`。

141 项前端测试、TypeScript、6 项原型工具回归、104 个源文件及 12 个关键动效校验通过。含空格的自定义路径通过 Core BuildOnly、63 次合成 HTTPS 请求和 6 项路径拒绝用例。固定提交、生产构建和差异扫描证据随本轮审核交付归档。

## 2026-11-12 · OPS_PORTAL_FRONTEND_V1_CLOSEOUT

认证后的默认入口改为品牌选择，保留欢迎页与旧入口映射。身份读取支持取消。应用卡片及深链接同时要求目录与当前授权的匹配操作。管理审计更换查询后立即清空旧结果和游标。Core 夹具切换至 `5b97e4b8833ab0283e5fc8e116851d48849206ac`，文件上传按现行 Multipart 元数据顺序发送，读回文件元数据。下载使用 Core 签发的授权及到期时间。三项管理读取继续只读。

验证结果及受测 SHA 见[交付报告](DELIVERY_REPORT.md) 和原始回执。合成验证与浏览器证据分别登记。未接入公司 UAC、真实数据库或 NAS。看板、工具包发行和 P1–P4 业务后端仍待接入。交付为 Draft PR，等待独立审核。

## 2026-11-12 · Portal V1 OperationGuard 审查整改

集中管理写入锁。写前登记原操作，切换栏目或刷新后保留。已确认操作允许使用原对象 GET 核验；UNKNOWN 保持锁定。增加跨栏目、返回原页、读回失败、刷新恢复和存储失败的回归。Core、依赖锁及 Portal 数据库边界无变化。治理范围由独立 [文档中心 Draft PR #14](https://github.com/srinnnn/ops-platform-docs/pull/14)登记，证据见[交付报告](DELIVERY_REPORT.md)。

## 2026-11-12 · Portal PR #7 证据与管理读取复审

在原审查 SHA 的干净检出复跑 163 项前端测试及 79 次合成 HTTPS。探针补充逐阶段计数、请求与响应总数、Portal HEAD 和工作区状态。管理列表 404 清空旧数据、Cursor、选中对象及编辑表单。中央授权仍待审，浏览器和公司环境门禁继续独立记录。[交付报告](DELIVERY_REPORT.md)

## 2026-11-13 · Portal #7 完整独立审核整改

HTTP 202 写入保留原幂等键与 UNKNOWN 锁。自撤超管后按本人身份及版本读回并刷新管理权限。目录核验要求安全整数版本。品牌选择器在授权未加载时显示「选择查看」。原型校验只接受两项显式改名，缺失迁移目标返回失败。静态构建随包包含第三方声明。固定源码的 169 项前端测试、7 项原型工具测试、104/12 原型核对、Core Go 测试、79 次本机隔离 HTTPS 与构建通过。[交付报告](DELIVERY_REPORT.md)

## 2026-11-12 · Portal 本人操作回执

新增有效员工本人回执入口、显式确认、跨会话核验和受保护的 Multipart 文件名传输。隔离 HTTPS 同源探针通过 53 个请求，包含两个独立会话、一次合成提交回执丢失和自撤超管。Chromium 因本地夹具证书未受信任停在证书错误页，界面验收仍待完成。

## 2026-11-12 · Portal #8 更新至 PR #7 与 Core #34

合入 Portal #7 `9a6b034`，保留管理读取拒绝后的状态清除。隔离夹具固定 Core main `1003ac12`。合并回执探针与逐阶段计数，要求 Portal 工作树前后干净且夹具清单绑定同一提交。合并工作树前端测试 25 文件、171 项通过，包含 PR #7 新增的列表 404 回归。干净源码 `f4f6d9d` 复跑 171 项前端测试，TypeScript、Vite、Core Go 测试、回执模式 53 次与基线模式 79 次同源 HTTPS 均通过。Ego Lite 实测 UNKNOWN 后门禁锁定、跨标签页及重登恢复、自撤超管和上传回执通过。详情见[交付报告](DELIVERY_REPORT.md)。[Portal Draft PR #8](https://github.com/srinnnn/ops-portal/pull/8)

## 2026-11-12 · Portal #8 旧 OperationGuard 兼容整改

回执开关启用时恢复当前员工的旧标签页记录，并在受保护写入前再次检查。旧 `applied` 仅在原对象读回通过后清除，旧 `unverified` 保持锁定并提供人工核验指引。损坏或不可读取的记录保守锁定。复现基线 `8ee01a1`，实测源码 `8ff3c57`。定向测试 35 项和全量前端 175 项通过，TypeScript、离线构建、Core Go 测试、回执 53 次与基线 79 次 HTTPS、旧记录浏览器补验均通过。Portal 数据库与 Core 契约无结构变化。[交付报告](DELIVERY_REPORT.md)

## 2026-11-13 · Portal #8 合入实际 main 后复验

合入 Portal main `396d1114`，保留 HTTP 202 UNKNOWN、自撤超管身份刷新、旧标签页记录恢复和持久回执。Core 夹具固定到 #35 合并后的 `e465139f`。受测 Portal `fd52fc9`，180 项前端测试、Core Go 测试、53 次回执与 79 次基线 HTTPS、TypeScript 和构建通过。新组合的浏览器证据见[交付报告](DELIVERY_REPORT.md)。

## 2026-11-19 · PORTAL_BEE_BUILD_V1 镜像钩子单次诊断

后续用户授权继续修复及 SIT 重发；先核对公司标准镜像的真实 vmuser / sudo 约定，避免凭猜测新增权限。结果待实际执行，未提前标记修复通过。

- #5 / 1343624 已核实 base-norm 的 vmuser=700:700；Nginx 基础镜像有 sudo 1.9.13p3，但无该用户。新增真实用户及限定到 Portal/SIT 固定命令/路径的 sudoers，不复制标准镜像的 ALL 权限。
- 新增命名 PID 1 入口，TERM/QUIT 转发 Nginx QUIT 并等待；Jenkins 恢复正常流程，归档纳入入口和 sudoers。公司上传前验证增加完整原始钩子、合成日志挂载、权限拒绝和失败退出传播。Shell 语法和 diff 检查通过，真实构建/发布待执行。

- 按用户明确授权，BEE #4 / 1343616 在 slave-node211 完成已发布 digest 的隔离诊断，随后恢复原 Jenkinsfile，无永久新增检测阶段。
- 真实镜像以 UID 700 / GID 0 / 附加组 700 运行：sudo 存在但报 `you do not exist in the passwd database`、退出码 1；vmuser 不存在。`/tmp/portal-nginx` 对 UID 700 可写。镜像用户身份与平台日志钩子不兼容已复现，宿主挂载权限仍未知。
- 无业务、API、数据库或运行镜像变更；不打包、不推送、不部署，不执行原破坏性日志钩子。诊断收集 SUCCESS 不等于 SIT Ready；详见 PORTAL_BEE_BUILD_V1。

## 2026-11-23 · PORTAL_BIORE_P4_TASK_BOARD

新增碧柔员工复查入口、按幂等键查回、详情深链接、双文件状态和员工下载；管理中台使用统计接入 P1／P4 独立来源。SIT 同源配置支持共享业务 Service。本轮授权覆盖 Portal 分支开发及验证。

本地 TypeScript 和构建通过，29 个测试文件共 234 项通过。Chrome 合成接口演练覆盖一次创建回执丢失、同任务查回、部分归档、两次下载字节核对、P4 新增从 0 到 1 和 P1 不可用。隔离 Nginx 检查 P4 已配置转发和缺配置的 503。共享后端未上线，公司 UAC、自动归档、SIT 计数与生产 LIVE 待验。

## 2026-11-23 · PORTAL_BRAND_WALL_RESTORE

依据用户确认，正式 /downloads 恢复 b3fbf0c 的三张准备卡片、可搜索的品牌筛选器、双行 Logo 墙和星点背景。Core 品牌目录保留加载、失败和重试提示。TypeScript、Vite 构建、29 个文件共 234 项前端测试通过。Chrome 在 1440 和 390 像素宽度以合成品牌目录验证双行、暂停轮播、点击 Logo、返回巡览和筛选跳转。

## 2026-11-23 · PORTAL_TOOLS_ADMIN_NO_STARS

工具集和管理中台均不挂载背景星点画布。工具集保留三张准备卡片、品牌筛选、双行 Logo 墙和轮播控件。TypeScript、静态构建和 235 项测试通过。1440 与 390 像素宽度下，本地浏览器验证两页均无星点画布，并验证按 Logo 或筛选进入品牌详情、返回与暂停轮播。

## 2026-11-24 · 首批 SIT 试点入口

增加 ANF/HCO 活动复查、BAPE 价格核验以及碧柔日报品牌入口，使用 Core 应用开通及员工权限。新增同源 P1 路径转发。

## V2 本地候选 / Local delivery candidate

加入待装配的 P2 模块源码及 P3 本地同源代理，保留公司 Jenkins、Nginx 与 SIT 发布配置。 / Stage P2 module sources and P3 local development routing; preserve corporate Jenkins, Nginx and SIT delivery settings.

### P2/P3 本地交付适配 / P2 and P3 local delivery preparation

生产静态构建将 P2 工作台纳入 `dist/workbench/p2`。上海 SIT 的 P2、P3 通过 `FUNCTIONS_SIT_SERVICE` 访问同一个已核对版本的 Functions 服务，缺少此配置时返回 503；P2 页面与 API 由后端授权。Windows 生产构建与合成 HTTPS 路由测试通过。公司镜像与真实 SIT 待验证。

The production static build includes the P2 workbench under `dist/workbench/p2`. The SIT candidate uses `FUNCTIONS_SIT_SERVICE` for P2 and P3 after the unified image is verified and returns 503 when this setting is absent. P2 authorizes HTML and API requests. The Windows build and synthetic HTTPS route checks passed. Company image and SIT verification remain pending.

P1 上游缺失时返回 503，避免通用 SPA 回退返回 HTML。已用同版本 Windows Nginx、合成 Core 和 P2/P3 应用复核。 / P1 returns 503 without its upstream instead of falling back to SPA HTML. Verified with the same Nginx version on Windows, synthetic Core and the P2/P3 applications.

### 业务运行数据

确认版业务运行页的任务状态和业务域对比已接入 Core 的业务结果只读接口。可区分已核实的零值、尚未接入及读取失败。

## 2026-12-06 · A17 创建任务提醒接线

创建弹窗所选接收人与提醒时间传至原任务，立即提醒不再需要前端伪造时间。断线后按原操作回执查回并确认对象；完成确认后释放员工写入门禁。恢复丢失响应的草稿时保留原准备设置，准备页不能修改入口已确认的执行时间。默认历史Functions门禁、已确认Demo布局与CSS不变。本机证据与未接线字段见DEVELOPMENT；未宣称SIT通过。

## 2026-12-06 · A17 任务名称接线

创建任务名称不再被忽略。名称与原准备设置及恢复凭证一起保存，Core按执行独立持久化，列表、首页、详情及通知使用该名称并保留原编号。名称提交结果未知时先核对原操作，再继续通知登记；不重新派发原任务。敏感操作仍按应用审批未接入状态阻止创建，已确认布局与CSS未改变。

名称与提醒的明确失败不再无限显示核对中。只有重新读取确认NOT_APPLIED后才允许员工重新登记该项，保留原失败回执与原执行；结果未知仍禁止重送。
