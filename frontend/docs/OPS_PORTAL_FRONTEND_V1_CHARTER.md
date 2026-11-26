---
document_id: OPS-PORTAL-FRONTEND-V1-CHARTER
title: "Portal 前端实施目标卡"
version: V1.0
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-16
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；其余按文档中心实际状态"
---

# OPS_PORTAL_FRONTEND_V1

## PORTAL_UNIFIED_SURFACE_LOGIN_V1 · 2026-11-16

DEVELOPMENT，用户四条新批注授权 Portal 展示层修正。基线 `3df2202b61d3a1ddfcb0ef3a568ed8abefbc7dfa`；仓库 `srinnnn/ops-portal`，分支 `codex/portal-workspace-layout`，开工工作区干净。按最新用户 AGENTS 使用 software-delivery-control 1.6.4，原 validator 完整性校验通过（83 文件），替代历史 1.6.3 要求。COMMIT_PUSH，仅此仓功能分支，不合并、不部署、不执行 LIVE。

问题校准：欢迎页顶栏仍使用 1280px 居中边距，工作页又单独覆盖边距；侧栏一个硬编码不透明浅色、一个硬编码深色，导致统一背景不能贯穿。复用并扩展同一顶栏网格、共享侧栏颜色变量及 HeroPage；登录仅变更呈现，不改变 UAC 协议或权限。

| ID | 输入 / 动作 | 可观察结果及证据 |
| --- | --- | --- |
| A1 | 桌面全屏、常规宽度、手机进入四类页面 | 顶栏品牌和账号靠两端，导航不重叠、不横溢；Ego 实测实际视口与截图 |
| A2 | 选择品牌、切到管理菜单 | 两类侧栏同一暖色透明背景与选中色，背景贯穿内容区，不再出现黑色侧栏 |
| A3 | 未登录、鉴权中、失败重试及已登录欢迎 | 使用同一星系组件；未登录不请求受保护目录；既有 UAC 入口不变、失败可重试、不重复跳转 |
| A4 | 全站回归、减少动态效果、构建及交付 | 前端全量与类型检查通过，静态包可运行；本地合成浏览器标 MOCK_ONLY，固定源码及包哈希 |

AGENT_MODE=MULTI_AGENT：`/root/galaxy_login` 独立负责 LoginPage、HeroPage 及定向测试；主 agent 负责共用 CSS、路由鉴权等待呈现、集成验证与交付。G1–G6 对应本表四项；API / 数据库 / Core / P1–P4 规则无修改，不新增公开品牌接口。正常访问无需额外运营动作；真实公司登录、目标 SIT、生产状态不由本地演示替代。DONE_WHEN 为适用验收通过、证据归档及功能分支远端 SHA 回读，独立视觉审核保留为下一步。

机器验收摘录按同一目标拆分：`A4.scope / G1` 仓库与授权，`A3.contract / G2` 既有登录路径，`A3.security / G3` 匿名不读品牌，`A4.tests / G4` 全量与类型检查，`A4.build / G5` 干净构建与包哈希，`A1-A3.visual / G6` 响应式、统一配色与登录交互。六项适用于本地候选；真实 UAC、SIT 与生产不属于本轮 PASS 范围。

## PORTAL_BROWSER_COMMENTS_8 · 2026-11-16

DEVELOPMENT；本会话用户授权修复本地演示的八条批注，功能分支 `codex/portal-workspace-layout`，起点 `59b2f92f6c5d84aaea0941c5a50d68355156c7a0`。仅修改 Portal 展示组件、静态品牌素材及受影响文档；Core API、角色和业务授权保持现状。沿用 COMMIT_PUSH，不合并、不部署、不执行 LIVE。

| 验收 | 可观察结果 |
| --- | --- |
| A1 / A8 | 工作台与管理页采用一致的侧栏/内容结构；品牌单列展示 Logo 和名称，切换品牌时侧栏位置和宽度保持一致 |
| A2 | 首页品牌 Logo 随星系实际旋转，无文字替代及矩形底板；保留暂停、拖动及减少动态效果 |
| A3 | 目录和轮播复用可追溯的品牌素材；仅在 Core 返回的品牌中匹配展示，无新增授权或第二份品牌主数据 |
| A4 | 工具三卡依次为使用指南、运营客户端、Chrome 扩展 |
| A5 | 导航、页面及关联提示统一使用「我的操作」，UNKNOWN 状态、本人确认和写入保护规则保持现状 |
| A6 / A7 | 管理页采用与工作区一致的暖米色背景/面板，去掉侧栏重复标题 |

复用现有 BrandWorkspace、BrandLogo、Canvas 动画和 Core 请求层。MULTI_AGENT：主 agent 负责布局、动画、文案与整体验收，独立素材 agent 只写 Logo 资源、匹配组件和来源记录。适用 G1–G6：用户批注、数据边界、权限回归、全量测试、可运行静态构建、Ego 实际交互。最终构建哈希及源码绑定外部不可变交付记录；本地合成演示标为 MOCK_ONLY，真实 SIT 和正式分发另行验收。

## PORTAL_BRAND_DIRECTORY_SUPERADMIN_ADAPTATION_V1

阶段为 DEVELOPMENT。本次用户授权在 Portal main `c03a6564a0bb71474f2dbc5c735149ef69271994` 上适配只读品牌目录，完成隔离验证、构建、提交推送及 Draft PR。功能分支为 `codex/portal-brand-directory-v1`。Core 固定为 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，Core 和文档中心只读。合并、生产部署及 LIVE 未授权。

| 验收 | 可观察结果 |
| --- | --- |
| A1 | 超管分页读取完整启用目录及主数据，普通员工只读授权目录。复用 Core 查询和分页，不维护品牌或别名副本。 |
| A2 | 品牌目录可见与应用入口授权独立。超管没有有效品牌成员关系时，工作台保留品牌信息及管理入口，阻断 P1–P4 应用入口。 |
| A3 | 身份切换、退出、失败、401/403 和迟到响应均清理或隔离旧数据，读取失败可重试。 |
| A4 | 定向及全量回归、TypeScript、Vite 构建和隔离 Core 验证记录固定版本和产物哈希。浏览器与目标环境验证分别记录。 |

复用现有 `coreAll`、身份上下文、品牌成员读取与应用入口授权校验。单一工作台调用链为主，组件与测试紧耦合，单代理实施。复审、目标 SIT 和生产准入分别登记。

## OPS_PORTAL_SPACE_UI_V2

审计消费增量任务 `OPS_PORTAL_AUDIT_DASHBOARD_CONSUMER_V1`。按冻结契约在 PR #9 基线 `c6e5baa` 接入 Core #37。验收覆盖三张卡片、24 小时趋势、两列表分页、部分覆盖与 null、独立错误重试、403 联动清理、页面恢复与迟到响应。写入范围限 Portal 审计读取及其测试、文档。生产与目标 SIT 分别登记。

用户批准星系样稿并要求更新 Portal，补充要求子页面使用稍亮的螺旋星系和工具集品牌轮播墙。阶段为 DEVELOPMENT。基线为已确认的 Portal main `5337bfd088c62132618074fe71fbd44e8c300e5b`。范围为 Portal 前端、合成验证及功能分支交付。

| 验收 | 可观察结果 |
| --- | --- |
| A1 | Logo 回首页。标题居中、星系可拖动和暂停，点击进入工作台后散开，减少动态效果可直接进入。 |
| A2 | 工作台可搜索已授权品牌。工具集显示三板块和可暂停的品牌轮播。 |
| A3 | 管理中台仅对超级管理员开放。审计卡片和北京时间 24 小时趋势使用 Core V1.0 `GET /statistics/audit-summary`。最新失败和普通审计明细独立分页，明细筛选或翻页不改变汇总。收到 401 或 403 时清理审计数据、Cursor 和在途请求，页面恢复可见时重新鉴权。原有操作回执及恢复机制保持兼容。 |
| A4 | 通过类型检查、组件测试和隔离构建，记录 Git 与产物身份。 |

PROJECT_STAGE=DEVELOPMENT。文档中心 main f8f9f927 的现有授权只含 Core；本会话用户明确 PLEASE IMPLEMENT THIS PLAN 新增授权 Portal 本地实现、合成验证及功能分支交付。中央登记待另仓治理同步；不改中央登记、不扩大为 Core/P1-P4 实现或生产授权。

PRIMARY_REPOSITORY=srinnnn/ops-portal；BRANCH=codex/ops-portal-frontend-v1；BASE_COMMIT=23a3a7c2bef72c6368dd31ed37279f3c9554090f；开始工作区干净。WRITE_SCOPE=本仓前端/测试/文档/本地开发工具。其他仓只读。
GIT_AUTOMATION_MODE=COMMIT_PUSH；AUTHORIZED_REPOSITORIES=[ops-portal]；AUTHORIZED_BRANCH_PATTERN=codex/ops-portal-*；PUSH_AUTHORIZATION=YES；AUTO_MERGE=NO；AUTO_RELEASE=NO。

MVP_GOAL=员工经公司登录入口进入授权品牌，使用已接入应用；管理员通过 Core 契约维护公共资料；保留原型交互动效。
MAINLINE=原型固定→公共组件迁移→Core身份/品牌→可实现管理页面→本地验证。M5 审计看板已接入 Core V1.0。其他运营看板数据、工具包发行与 M6–M9 业务契约的待接入部分继续登记。
SOURCE_OF_TRUTH=Core身份/权限/配置；P1-P4业务状态；原型SHA清单提供视觉来源。STATE_OWNER=服务端业务事实，前端只持展示/表单/当前品牌。SIDE_EFFECT_BOUNDARY=仅获权API，禁止重试未知写入。

| ID | Gate | 验收与证据 |
|---|---|---|
| A1 | G1 | 原型文件hash、复用与依赖差距可追溯，源目录不变 |
| A2 | G2 | API字段、分页、CSRF、幂等/revision与异常负例通过 |
| A3 | G3 | 匿名/越权拒绝、跨品牌隔离、失效、无任意跳转 |
| A4 | G4 | 身份→品牌→应用→权限及管理变更本地Core集成；合成OIDC单列 |
| A5 | G5 | 干净构建、静态包hash、启动/停止/配置失败和回退 |
| A6 | G6 | 原型动效桌面/手机、键盘、快速中断与降级的截图/录屏 |
| A7 | G4 | M5-M9真实业务及完整接口未就绪项不得标PASS |

DONE_WHEN=适用验收完整通过、独立审核通过且无P0/P1后才可完成约定版本。可交付阶段成果，不能称完整Portal完成。
AGENT_MODE=MULTI_AGENT；按Skill ref20：主agent整合/原型/品牌，API agent写api与auth，管理agent写admin；不共享写文件、锁文件与配置由主agent独占。
REUSE=原型全部动效/品牌组件/CSS/现有交互测试。EXTEND=数据源/路由/授权。NEW_CODE_REQUIRED=Core适配/管理员UI/隔离测试工具。
UI_REFERENCE=docs/prototype-baseline.json；MOTION_PROFILE=原参数保留，任何可见差异登记；不强加其他UI主题。UI验收未执行保持NOT_TESTED。
TASK_PROGRESSION_REQUIRED=正常请求后自动读回；缺资料/冲突/UNKNOWN解释下一步，不让运营指挥内部工序。EFFICIENCY_GOAL=不增加正常提交后人工工序指挥；真实提效基线尚未测量，不声明节省比例。
AUTH_CONTRACT_STATUS=本地Core REVIEW契约；真实IT待确认。浏览器只经同源Cookie/CSRF，无Token持久化或假身份头；合成Provider仅测试进程。
LOCAL_ENVIRONMENT=Windows x64、Node24、pnpm11；前端loopback专属端口，HTTPS证书仅临时目录；Core仅隔离测试SQLite/MemoryVault。无Docker/生产连接。
RUNTIME_BUDGET=20-50员工/10-30动态品牌为架构规划；容量性能未实测，不据此承诺吞吐。
LOCAL_BUILD=PARTIAL；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED=NOT_RUN；LIVE=NOT_RUN。
REMAINING_GATES=管理成员/开通读取、资源/数仓列表、其他运营看板数据接入（运行中项目、今日新建任务等）、工具包发行、P1-P4契约、真实IT及独立审核。
NEXT_ACTION=迁移原型，按已实现Core契约实现本地消费者并验证。

## 本轮协作与验收增量

实际子任务：/root/core_client（API/身份）、/root/management_ui（管理UI）、/root/local_integration（隔离Core/OIDC工具）；工具真实task IDs按会话记录。主agent迁移/路由/品牌/文档并运行最终整合。独立静态审核由core_client只读管理源码，发现并复验P1；不是生产候选独立最终审核。

A1=PASS（source104/关键动效12）；A2=PASS（已实现消费者单元/组件）；A3=PARTIAL（合成网络负例，真实公司身份待验）；A4=PARTIAL（72前端测试、31网络请求，浏览器HTTPS被本地证书阻断）；A5=PARTIAL（构建通过，最终干净源码产物另绑）；A6=PARTIAL（合成交互与截图，完整原型对照/录屏导出待验）；A7=BLOCKED（契约/业务）。不授予完整DONE或正式候选。

## OPS_PORTAL_FRONTEND_REMEDIATION_V1 目标卡增量

本会话用户同名任务明确授权本轮 Portal 修复、合成验证、commit、push 和 Draft PR。PROJECT_STAGE=DEVELOPMENT；中央既有登记仍仅含 Core 授权，本次 Portal 授权证据为本会话原文，不代改中央登记。RELEASE_AUTHORIZATION=NOT_GRANTED。

BASE_SHA=8a2d9f67b931ea86d195184b2909f670e468d8fa；BRANCH=codex/ops-portal-remediation-v1；开始工作区干净。CORE_DEPENDENCY=0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7（只读，树2550244ce645435ad2b9e106c45a69ebf4a2a3b7）。WRITE_SCOPE=本仓品牌状态、API错误适配、相关测试、固定依赖验证工具与实际受影响文档；不改 Core、原型、CSS、动效组件、依赖锁或生产环境。

| ID | Gate | 本轮验收 |
|---|---|---|
| R1 | G2/G3/G4 | 品牌目录与当前品牌请求状态分离；并发失败不覆盖；身份/品牌切换清空旧数据，取消与迟到响应不能跨上下文显示 |
| R2 | G2/G3/G4 | 严格保留服务端 boolean retryable、status、脱敏code/request_id及outcome；未知/非法保守默认；不展示任意message、不自动重放写请求 |
| R3 | G2/G4 | 固定Core真实路径/字段核对及本地隔离合成OIDC/HTTPS探针；缺少成员/开通读接口继续待接入 |
| R4 | G4/G6 | API、AuthProvider、BrandWorkspace、管理页及全量测试、TypeScript、生产构建；104源文件和12关键动效校验，无CSS/品牌/响应式重构 |
| R5 | G1/G4/G5 | 全diff和敏感信息检查，显式暂存，源码commit/静态包hash/远端SHA可追溯；Draft PR交ChatGPT独立复审 |

AGENT_MODE=MULTI_AGENT；AGENT_DECISION_REASON=两个独立修复可按文件隔离，按Skill ref20实际委派。TASK_SPLIT=/root/remediation_workspace仅workspace源码/测试；/root/remediation_errors仅api/core源码/测试；主agent契约核对、工具、文档、最终整合与Git。REVIEW_MODE=交叉只读源码审查及主agent最终BASE→FINAL审查，最后由用户ChatGPT独立审核固定SHA。

REUSE=现有请求层、取消/代次、品牌视觉与Core隔离工具；EXTEND=独立请求状态和错误字段解析。Bug先测试复现后修改。不新增业务入口、自动重试或后端。UI_REFERENCE与MOTION_PROFILE沿用上文；本轮只增加必要加载/错误提示，不变动动效参数。无公司UAC、生产Cookie或浏览器证书绕过。

DONE_WHEN=R1-R5有真实本轮证据并提交Draft PR，状态停留PENDING_CHATGPT_SECOND_REVIEW；不等于M4/M9、正式候选、部署或LIVE完成。回退可恢复BASE静态包，无数据迁移。原有完整浏览器动效对照及真实环境验收缺口继续保留。

## OPS_PORTAL_MANAGEMENT_READ_INTEGRATION_V1

PROJECT_STAGE=DEVELOPMENT。中央原阶段登记的 Core 范围保持原文。本会话的同名任务明确授权 Portal 三个管理读取的本地实现、合成验证和独立分支 Draft PR，用户已更正任务 MANIFEST 为全局固定 64 位身份。批准契约为中央 `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 的管理读取 V1.1。已有 PUT 的批准须独立核实，当前仅开发 GET。RELEASE_AUTHORIZATION=NOT_GRANTED。

BASE_SHA=`4507d8c1fbdea44c515473b25d75a3a74488efef`，BRANCH=`feature/ops-portal-management-read-v1`，CORE_DEPENDENCY_SHA=`f1c51175a0c5a75b1701a0b9f6ca7d43f0ec6b99`。正常路径为管理员选定品牌或员工与品牌后自动读取，用户可查看更多结果。Core 为配置、成员关系和授权代次的事实源。Portal 复用现有管理导航、控件、样式及 ApiError。

| ID | Gate | 本批验收 |
|---|---|---|
| MR1 | G1/G2 | 固定 Skill、前置 PR 已合并、正式 Core 依赖与专项消费者确认有证据。 |
| MR2 | G2/G3/G4 | A 配置/状态/版本、B1 单对象及 B2 独立关系正确显示。依赖失败、未配置、停用及历史失效分开。 |
| MR3 | G3/G4 | 取消、权限拒绝、身份/品牌范围和迟到响应保护。下一页一次消费，409/422 回首页，UNKNOWN 不复用。 |
| MR4 | G4/G5/G6 | 前端全量、TypeScript、Vite、固定 Core 合成 HTTPS、原型 104 和关键动效 12 核验。 |
| MR5 | G5 | 固定 Portal 源码、静态包哈希、完整 diff、显式暂存、远端 SHA 回读与 Draft PR。 |

AGENT_MODE=MULTI_AGENT。`/root/management_ui` 负责品牌开通面板，`/root/remediation_workspace` 负责员工成员面板，`/root/local_integration` 负责隔离 Core 夹具与 HTTPS 验证。主 agent 负责 API 适配、共享读取状态、正常管理入口、最终合并验证、文档与 Git。现有品牌与响应式样式作为 UI_REFERENCE，原型动效作为 MOTION_PROFILE。用户操作为选择对象和按需分页，系统自动拉取与清理旧范围。真实使用负担未测。

本地交付停止点为固定 SHA 的 Draft PR。正式候选另需适用环境与独立审核。可恢复到基线静态包，Portal 无数据库迁移。

## OPS_PORTAL_PATH_PORTABILITY_V1

当前 DEVELOPMENT 阶段。本会话授权在集成分支 `codex/ops-portal-frontend-v1` 修复路径并推送，基线 `fdfe5854b6774c3270b2f4284744a4e7ec01c139`，审核对照 main `23a3a7c2bef72c6368dd31ed37279f3c9554090f`。复用原型摘要、合成 HTTPS 探针及离线 Core 归档。Core 固定到 `f1c51175a0c5a75b1701a0b9f6ca7d43f0ec6b99`。

验收覆盖原型目录参数与环境变量、缺失路径的非零失败、104 源文件及 12 动效摘要、Core 夹具路径和缓存配置、BuildOnly 及 63 次合成 HTTPS 请求。前端全量、TypeScript、生产构建、路径和敏感信息扫描及完整差异检查均需执行。AGENT_MODE=MULTI_AGENT。主 agent 负责原型工具、回归及交付，`/root/local_integration` 负责夹具工具和真实本地探针。交付停止点为原集成分支新提交及证据，等待 ChatGPT 第二轮审核。

## OPS_PORTAL_FRONTEND_V1_CLOSEOUT

集成基线 `4c7bf55591845cb2825b7c743af0b618f9900301`，目标 main `23a3a7c2bef72c6368dd31ed37279f3c9554090f`，Core 只读联调版本 `5b97e4b8833ab0283e5fc8e116851d48849206ac`。文档中心 `048ccaf4853dd4a6e072c4f0489d84366440d7f2` 登记 DEVELOPMENT；本轮任务授权 Portal 本地实现、隔离验证、现有集成分支推送及面向 main 的 Draft PR。

复用 Core 客户端、现有页面、品牌组件及合成工具。并行实施文件消费者和独立 Core 夹具，主任务负责身份、工作空间、管理状态及集成验收。范围排除公司真实服务、PR #4/#5、后端扩展和正式发布。

| ID | 门禁 | 固定版本验证 |
|---|---|---|
| A1 | G1 | 仓库、授权、复用与范围核对 |
| A2 | G2 | Multipart、下载授权、revision 与 Cursor 兼容 |
| A3 | G3 | 同源、CSRF、权限隔离与 UNKNOWN |
| A4 | G4 | 前端全量测试和固定 Core 合成 HTTPS |
| A5 | G5 | 冻结锁安装、类型检查、生产构建、静态 SHA256 |
| A6 | G6 | 原型 104/12、浏览器桌面和 390px、操作及动效证据 |

完成条件为逐项通过并交付固定 SHA。受环境阻塞的项保留原始证据和未完成状态。Draft PR 供独立审核。

## PR #7 · OperationGuard 审查整改

审核基线 `0e469e560ff99614862221c0640f30dcc375e6a1`。用户明确批准同一标签页最小操作记录，Core 保持冻结。成功标准为管理员写操作统一走门禁，UNKNOWN 和已写入待读回操作跨页面及刷新保留，禁止生成新键绕过原操作。已知成功只允许以现有 GET 恢复；仅明确未生效或核验成功可解锁。验收覆盖换栏目、返回原页、成功后读回失败换页、刷新恢复、存储不可写和并发提交。中央登记由独立治理 PR 审核；真实 HTTPS 浏览器仍是 V1 完成门禁。

## OPS_PORTAL_PR7_INDEPENDENT_REVIEW_REWORK

DEVELOPMENT。依据本轮用户独立审核和 Portal V1 实施授权，在 Portal #7 `9a6b034` 上完成审核整改。Core `5b97e4b` 作为固定只读联调基线。更新 Portal #7 和中央 Draft PR #14 的固定版本描述。

| 门禁 | 验收 |
| --- | --- |
| G1 | 提交只覆盖审核整改，保留 Draft，回读远端 SHA |
| G2/G3 | 202 写入保持 UNKNOWN 门禁，禁止自动重试，读回版本类型严格校验 |
| G4 | 自撤超管刷新身份，原型目标缺失失败，前端全量和固定 Core HTTPS 通过 |
| G5 | 干净源码构建并核对通知随包和产物 SHA256 |
| G6 | 未查询品牌显示中性提示，管理员自撤后导航失效 |

先等待独立复核与中央治理审批，再处理合并。第三方许可与公司内部正式分发需负责人确认，最终 Portal V1 需包含 Portal #8 的持久回执。

## OPS_PORTAL_OPERATION_RECEIPT_CORE34_REVALIDATION

项目阶段 DEVELOPMENT，依据文档中心 main `b0ffd895`。本轮用户确认的一次性实施授权登记于文档中心 PR #14 `1372f632`，范围为 Portal #8 的基线同步、隔离联调、测试、构建及功能分支交付。Portal #8 保持 Draft，等待独立审核。Core #34 的合并依据独立授权，联调只读使用 Core main `1003ac125710b145c0e31e162dee96bff0f31b05`。

Portal 起点 `ebd8a4a99984d7575155a0d74cf962725ae847dd`。合入 PR #7 `9a6b0347687e29d58cc92d4ebfd264e6a2a12f97`，保留拒绝后清空管理状态及探针证据绑定。复用既有隔离 SQLite、合成 OIDC 和同源 HTTPS 入口。Core 是员工级门禁、回执与确认事实源，Portal 继续通过 API 读回。操作结果未知时锁定新提交，用户只在读回后决定是否确认。

| ID | 门禁 | 验收 |
| --- | --- | --- |
| A1 | G1 | PR #7 与原 PR #8 历史均保留，功能分支正常推送并读回，PR 保持 Draft |
| A2 | G2 | 回执查询、本人确认、上传文件名和对象版本按已批准的 V1.0-draft.12 接口读回 |
| A3 | G3 | 合成 UNKNOWN、员工级门禁、身份边界、自撤超管后管理权限拒绝 |
| A4 | G4 | 运行全部前端测试与同源 HTTPS 探针，固定 Portal 和 Core 源码版本 |
| A5 | G5 | 前后端独立构建，在本地隔离环境通过 API 联调，记录产物哈希。目标环境部署演练另待授权和环境 |
| A6 | G6 | 浏览器实走跨标签页、退出重登、对象读回、确认及上传回执 |

单 agent 执行。冲突处理与验收共享一个 Portal 工作树及本机固定端口。所有本地验收通过且远端固定 Draft 后提交独立审核，正式候选准入另依目标环境和审核证据。

## OPS_PORTAL_OPERATION_RECEIPT_LEGACY_GUARD_REWORK

DEVELOPMENT。以独立审核 CHANGES_REQUIRED 的 Portal #8 固定提交 `8ee01a1` 为整改起点，Core main `1003ac12` 为只读联调依赖。本轮用户要求修复标签页旧记录、复验、更新 Portal #8 描述及同步文档中心 PR #14。复用既有 OperationGuard、同员工存储键、只读业务对象核验和管理审计入口。

| ID | 门禁 | 验收 |
| --- | --- | --- |
| A1 | G1 | Portal #8 与文档中心 PR #14 仍为 Draft，基线与固定 HEAD 可回读 |
| A2 | G2 | 旧 `applied` 只在原对象、作用域及版本通过只读核验后清除 |
| A3 | G3 | 旧 `unverified`、损坏记录以及提交前才发现的旧记录保持锁定，禁止发起新写入或自动重试 |
| A4 | G4 | 定向回归、全量前端测试和固定 Core 的合成 HTTPS 两模式探针通过 |
| A5 | G5 | 固定源码离线构建、隔离运行、产物哈希。目标环境部署演练另行验收 |
| A6 | G6 | UNKNOWN 提示引导人工只读核验，旧 `applied` 提供一次读回动作，版本不匹配继续锁定 |

单 agent 执行，Portal 与文档中心各自提交。合成环境只验证原标签页迁移，跨设备兼容及发布审批仍按原门禁。最终交付新固定 SHA，待独立复审。

## OPS_PORTAL_PR8_MAIN_396D1114_REVALIDATION

DEVELOPMENT。文档中心 PR #14 已合并至 `e3fef187`，本轮授权将 Portal #8 `aabcc8e` 更新至已合并的 Portal main `396d1114` 并本机复验。联调使用 Core #35 合并后的冻结 main `e465139fe06d7ded6a645701f33bcd39446072e9` 及现有合成 OIDC、隔离 SQLite 夹具。

- G1：保留 #8 历史并合入实际 main，PR Base 指向 main，保持 Draft。
- G2/G3：保留 HTTP 202 UNKNOWN 门禁、自撤超管身份刷新、旧记录保护和持久回执确认契约。
- G4：重跑全量前端与两个同源 HTTPS 探针，绑定 Portal/Core SHA。
- G5：从干净源码构建、核对包内第三方声明并固定产物哈希。
- G6：在本机浏览器验证旧记录恢复、回执门禁、重新登录、跨标签页、文件读回和自撤超管。

单 agent 处理同一分支的合并与验收。独立审核以最终固定提交为准。目标环境、正式发布和生产部署按原审批门禁执行。
