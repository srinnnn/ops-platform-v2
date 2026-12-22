---
document_id: OPS-P1-DATA-DOCS-CHANGELOG-MD
title: "变更记录"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-26
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 变更记录

## 2026-12-22 · RAPIDO 复查（中台源码候选，未部署）

原 P4 试点服务按登记范围挂载常规促销标准和只读复查接口，保留缺证提示及已核实差异。浏览器优惠券任务要求员工本人逐券复核，按最新归档核实结果。商家配置不变。

## 2026-12-15 · Rituals 新品核价（源码候选，未发布）

第六个工作区需明确登记两家渠道店铺、工作区及停止证明信任，并具备受控保留组件和 PDF 运行依赖。缺失时不启用该范围。客户端只采集所需字段，核价与归档在服务端完成。原租约下可查询迟到的归档结果。

## 2026-11-27 · 正式镜像输入 / Formal image inputs

核验 P1/P4 离线包和底座兼容包。正式入口要求显式配置，隔离测试配置由调用方挂载。本次补充安装前校验和宿主机预检。

The formal image requires explicit configuration. Isolated tests may mount a fixture. Host preflight checks the three named build contexts, and the Dockerfile checks P1 inputs before the first package installation.

## 2026-11-26 · Functions 系统验收镜像 / Functions system acceptance image

增加独立 Linux 验收镜像和进程入口。镜像复用 P1/P4 共用监听器、P3 只读预览与 P2 Core 工作台。Windows 原生进程用实际 Core `65026ca` 验证 P2 员工鉴权、跨品牌拒绝、CSRF 拒绝和合成货盘切换读回。同提交三容器运行由隔离系统验收作业记录。

Added the isolated Linux acceptance image and launcher for the existing P1/P4 listener, P3 preview, and P2 Core workbench. Native Windows verification used actual Core `65026ca` to check P2 employee grants, cross-brand and CSRF denials, and synthetic board selection with readback. The system acceptance job records the same-revision three-container result.

## 2026-11-26 · P3 只读预览共用入口 / Shared P3 read-only preview

共用 Functions 入口可通过显式环境配置启用 P3，只读预览默认关闭。原 WSGI 和共用 ASGI 入口沿用相同的路由、Core 员工授权、Origin/CSRF 检查和预览流程。ASGI 读取请求时执行 2 MiB 上限及声明长度校验。Windows Python 3.12 通过 P1 碧柔 12 项、P1 ANF/HCO 4 项、P4 53 项、共用 P3 5 项和独立 P3 10 项。共用入口用合成 Core 权限回执验证零写入预览。目标镜像、Portal 路由和上海 SIT 的验证仍待执行。

The shared Functions listener supports explicit opt-in for P3 read-only previews and defaults to disabled. WSGI and ASGI use the same routing, Core employee authorization, Origin and CSRF checks, and preview dispatch. The ASGI reader enforces the declared length and a 2 MiB limit. Windows Python 3.12 passed 12 P1 Bioré, 4 P1 ANF/HCO, 53 P4, 5 shared P3, and 10 standalone P3 tests. The shared listener returned a zero-write preview under synthetic Core grants. The candidate image, Portal route, and Shanghai SIT still require verification.

## 2026-11-26 · V2.0 Functions 迁移候选 / V2.0 Functions migration candidate

登记 P1/P4 组合的固定离线构建输入、容器配置挂载和各业务域的本地验证入口。P4 使用合成工作簿代替原数据夹具。Windows Python 3.12 中，P1 12 项、P4 53 项、P2 23 项、P3 10 项通过。临时回环 P3 兼容探针通过，验证共享监听器上的运行路径和 Core 权限校验。

Recorded the pinned offline inputs, mounted site configuration, and isolated domain verification. Windows Python 3.12 passed 12 P1, 53 P4, 23 P2 and 10 P3 tests. A temporary loopback P3 probe verified routing and authorization through a synthetic Core permission service. The probe retains zero writes.

此前 staging 的 P4-only 镜像构建和合成启动通过。此前 P1/P4 组合离线镜像构建通过，Docker 宿主故障使组合启动未验证。当前工作树将 P4 二进制改为外部固定输入并移除环境专用默认值，目标定义还需重新构建验证。P2 与 P3 的正式组合部署仍需验证。

The earlier staged P4-only image built and ran with synthetic credentials. The earlier P1/P4 image built, and a host failure blocked runtime verification. Rebuild the current checkout to verify its externalized inputs. The four-domain release remains pending.

## 2026-11-25 · 上海 SIT 停止回执签名配置检查

上海 SIT 首批试点共享容器可读回 ANF、HCO、BAPE 的验签范围是否配置齐全，严格模式要求 ANF 与 BAPE 全部已登记店铺范围具备验签配置后才启动。默认健康响应保持兼容。定向隔离回归通过 24 个用例和 18 个子用例，覆盖只读健康检查、部分范围和跨范围配置拒绝、停止回执与员工机结束逻辑。实际上海 SIT 配置及员工复查验收单独记录。

## 2026-11-25 · BAPE V24 复查停止回执

BAPE 员工机侧车可对已批准的 V24 核价执行绑定本次任务、原表和租约。报告归档后，侧车在 V24 核价线程确认无活跃工作并关闭专用浏览器，再签发 P4 停止回执。正常重试沿用原批次和签名，关闭失败与重启后的未确认任务继续保留原记录和店铺锁。

隔离验收使用已校验的 V24 本机程序和合成 PLU/SKU 导出，测试原受控流程、签发与 P4 验签、错租约、重复回执和关闭失败。实际上海 SIT 的签名凭据和员工业务验收待接入。

## 2026-11-25 · ANF/HCO 复查停止回执

受控本机复查绑定本次 P4 执行、店铺、租约和原表。专用浏览器会话关闭且执行结束后，由本机工具签发同一绑定的停止回执。工具关闭失败或重启后无法确认时保留原执行记录，不重新启动同一请求。普通本机复查沿用原入口。

ANF 与 HCO 各通过正常关闭和关闭异常两个隔离 API 用例。覆盖终态先于关闭、签名及重复读回、错误围栏与进程重启。真实后台验收留给员工在上海 SIT 执行。

## 2026-11-25 · ADR023_FIRST_PILOTS_V1 固定正式镜像目标

Jenkins 将正式目标固定为 `p4-only`，由源码提交确定正式发布版本。显式的 `sit-pilots` 验证使用独立本地标签与证据目录，在 P1/P4 检查完成后退出。

用无网络的 Docker 命令替身验证了正式目标的双仓路径，以及组合验证成功和失败时均无仓库操作。真实仓库推送由 Bee 构建记录确认。

## 2026-11-25 · ADR023_FIRST_PILOTS_V1 P4 轻镜像

Bee 默认选择 `p4-only`。P4 离线清单加入已锁定的 `python-multipart==0.0.32`，ANF/HCO 和 BAPE 的路由可随同碧柔 P4 启动。显式选择 `sit-pilots` 可继续构建包含 P1 的组合镜像，并保留独立的 P1 验证。

隔离 Alpine 3.22.1 复现未安装 multipart 时的启动失败。按 P4 锁离线安装后，以非 root 用户运行实际入口，P4 健康返回 200，ANF/HCO、BAPE 和碧柔的匿名请求返回 401，BAPE 拒绝缺少表单并解析合成 multipart，未配置的 P1 路由返回 503。应用定向回归 25 项通过。Bee 镜像构建与真实员工 SIT 验收另行记录。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1 上海 SIT 共享构建

Jenkins 默认构建包含碧柔 P1 与现有 P4 的 `sit-pilots` 镜像。构建阶段自动获取并校验锁定的 APK 和 wheel，随后离线安装。双仓推送前检查 P4 健康和网页鉴权、P1 回环 worker 及 Calc 合成公式。

本地隔离 Alpine 3.22 下载并验证 283 个 APK 和 23 个 wheel，清单 SHA-256 为 `89bbf616f2d55b254aa22d9d87fc7a230cc6e5cd17743437e2d3b21b9e965ba1`。无外网安装后，非 root 共用启动配置返回 P4 健康、匿名任务查询 401、P1 回环健康，使用 Calc 25.2.5.2 回算并读回 `42`。Bee 实际构建与上海仓库归档以对应流水线记录为准。

## 2026-11-24 · ADR023_FIRST_PILOTS_V1 P4 和共享启动

ANF/HCO 与 BAPE 的试点任务、进度及归档回执通过各自的 Core 工作区保存。恢复按原任务及操作编号查回执。Bee 上海 SIT 共享镜像可显式选择三个试点配置，P1 进程使用独立工作区凭据及临时运行目录。BAPE V24 准备脚本核对已批准 ZIP 并生成 Core 目录。真实员工试用与存量切换待验收。

## ADR023_FIRST_PILOTS_V1 · 碧柔 P1 单日报

单日报使用 Core 工作区记录任务和文件回执。已有提交支持使用新容器恢复，并按员工身份重新领取下载授权。使用合成 Core 覆盖提交回执丢失、新运行目录恢复、同键重试、跨员工及跨品牌拒绝和下载校验。真实 SIT 文件、旧 SQLite 核对和数据导入待授权验收。

## 2026-11-24 · BIORE_SH_SIT_RELEASE_V1

为 Bee 上海 SIT 增加显式的碧柔网页启动配置。使用镜像内置的上海 Portal 和 Core 服务地址，继续从 Bee 读取各自的工作负载凭据。镜像构建分别验证隔离入口和上海 SIT 入口，正式任务列表对未认证请求返回 401。

本地 Shell 语法、12 项 P4 定向测试和回环进程检查通过。回环进程的健康接口返回 200，匿名任务列表返回 401。

## 2026-11-24 · BIORE_CORE_PERSISTENCE_V1

`biore_web` 使用 Core 工作区持久化任务、预览、进度、业务结果与回执。首次落地应用为碧柔。Portal 从 Core 获取 Windows 助手和 Chrome 扩展，P4 网页协调器使用无状态启动配置。隔离旧链路保留原 SQLite 接口。定向回归 17 项通过，覆盖独立凭据、替换 P4 实例、修订号冲突和原表提交回执丢失后的恢复。使用隔离凭据从示例配置启动进程并核对了健康和正式路由。公司 NAS、真实工作负载与上海 SIT 验收待联调及发布。

## BIORE_UPLOAD_TASK_V2

新网页链路在选表时创建待上传任务。Portal 绑定 Core 后，P4 将核验的原表交给 Core。确认规则后才派发。预览和已核验租约的员工机从同任务读取原表。结果包直接交给 Core，并按原操作 ID 回读重复请求。P4 保存业务记录及 Core 文件回执。旧任务仍使用原归档流程。包含既有归档路径的定向套件 40 项通过，覆盖提交响应丢失、重复和完整性校验。真实员工与上海 SIT 业务验收未运行。

## 2026-11-24 · P4_SHANGHAI_REGISTRY

上海 SIT 发布单 1035259 的 Pod 拉取 `02c39c7` 时返回镜像不存在。P4 Bee 构建在健康检查后将同一镜像推送到宝尊 Harbor 和上海 VPC 仓库。两个标签都能读回、镜像 ID 与摘要均一致后，构建才会归档两份摘要地址。

`bash -n` 通过。隔离模拟验证了双仓成功、健康检查失败、上海推送失败、上海拉取失败、镜像 ID 不符、缺少摘要与两仓摘要不符。真实镜像推送以相应 Bee 构建记录为准。

## 2026-11-24 · P4_OWL_SCA_FIX 依赖安全更新

P4 Linux 离线镜像使用 AnyIO 4.16.0、certifi 2026.11.20。P4 本地测试锁定 pytest 9.1.1，碧柔与 P4 的测试依赖下限同步更新。碧柔应用套件通过 254 项，跳过 7 项。

Alpine 系统 CA 包同步升级至 20261020-r0，移除受影响的 emSign ECC Root CA - G3。系统 TLS 客户端和 Python 应用均使用已更新的信任库。

构建 #14 的基础层含有 FreeType 依赖的系统解码库 brotli-libs 1.0.7-r5。P4 改用公司 Alpine 3.22.1 基础镜像，使用同一 Alpine 分支签名的 1.1.1-r0 离线升级该库。新版底座统一使用 Alpine 签名的 Python 3.12.16 和 musllinux pydantic-core，以修复原 GNU Python 构件在新底座启动时退出的问题。APK 与 Python wheel 共用 SHA-256 清单。Bee 归档健康容器中的 Python 和系统组件清单。

Bee 构建在同一容器通过健康检查后，随镜像摘要归档 Python 发行包和 Alpine 安装包记录，供 OWL 核对 HTTPX 可选 Brotli 依赖的实际安装情况。

## 碧柔后台补传和凭据启动接线

P4 协调器可从 BEE 对应环境变量读取凭据，后台从持久化台账续传碧柔原表和结果包。可恢复故障按退避策略重试，权限、冲突和校验问题保留待处理状态。

## 2026-11-23 · 碧柔对接 Core 服务归档

依据 Core PR #62 实现任务短期凭据、按文件 PUT 和按原操作 ID 查回执。隔离 P4 协调器在员工交接成功后启动归档，服务端可从原台账继续补传。两类文件的回执都匹配时显示已归档，员工仍通过授权下载核验文件内容。真实工作负载身份、员工远程交接和公司 NAS 留待 SIT 验收。见 [P4 说明](../p4/README.md#碧柔服务归档本地联调)。

## 2026-11-19 · P4 五套工具隔离文件归档

2026-11-23 碧柔接入可替换的服务归档传输，复用稳定操作 ID、待补传状态与授权下载核验。新增本地提交前后断线、回执匹配和读回失败回归验证。真实 Core 自动上传接入等待完整请求样例与 SIT 配置。

碧柔员工端增加隔离文件交接。协调器确认员工和任务归属，按冻结计划从现有证据 ZIP 提取并校验原表，将两类文件原子暂存。客户端可在丢失响应后重发原包，服务端沿用已有操作 ID 补传。

共用 Core 文件客户端和持久归档台账接入碧柔、ANF/HCO、哥伦比亚、RAPIDO 与 Rituals。文件按任务和角色保存操作 ID，可恢复回执并授权回读。真实 Core 对不完整结果的上报要求错误码，P4 补齐该字段。配置及补传见 [P4 说明](../p4/README.md)。

## 2026-11-17 · P4 插件绑定与启动前核验整改

哥伦比亚/Rituals 增加持久待协调记录，仅通过既有 Native `binding_status` 核对本地及 Core 完成后解除。修复 Rituals `inspect_batch` 先调用引擎再检查任务的问题，增加本机标准摘要和引擎交接前 Core 再检查。三套插件 P4 Native RPC 增加 15 秒无回信拒绝。P4 127 项回归、最终改动定向 6 项、Rituals 85 项及构建通过；哥伦比亚/Rituals 各三项真实插件隔离合成验证同轮通过。阶段日志和测试超时/进程树清理补齐；此前失败不冒充通过。无公共 HTTP、Core 源码、Envelope 或数据库迁移变更。完整启动竞争、运行中停止与正式身份仍未关闭，见 `p4/validation/P4_SIDE_FIXES_20261117.md`。

2026-11-16：RAPIDO 增加持久待协调记录与 Native Host 只读完成核对，重启后拒绝独立降级。隔离真实扩展、真实 Host 的重启及实际调价失租回传测试通过；读回后本地计算仍可继续，不宣称物理停止。P4 整组 127 项通过，详细范围见 p4/validation/RAPIDO_RESTART_20261116.md。

## 2026-11-16 · P4 本地启动保护

增加续租失败与本机、扩展启动竞争的同步点回归，以及 runtime 启动保护和原 HTTP 工具创建前的再次检查。此项处理已观察到的本地失败，不证明启动准入之后租约持续有效或工具已物理停止；真实身份与运行契约保持待确认。验证与固定版本见本次交付记录。

后续将本机 HTTP 创建请求与失败登记改为短时串行交接，轮询期间不持锁；扩展获取绑定 context 时重新确认 Core 执行/租约及本地状态，Rituals 带 P4 任务的采集先取 context。扩展 URL 公布检查到回调仍有竞争；实际启动、停止和远端 fencing 未验收。

## 2026-11-13 · P4 启动租约修复

修复初始 RUNNING 事件迟到回执被当成启动许可：分别在本机适配器调用与扩展入口之前回读执行状态与租约，失败进入 UNKNOWN。新增过期、取消、错绑及读回失败回归；不变更 Core API、Envelope 或数据库。正式身份、完整运行契约及分布式取消仍待独立验收。

## 2026-11-13 · PR #6 冲突与完成态整改

合入main 346dc5a，保留P1源码及六份共享说明的双方增量。修复execute_assignment/finalize_external仅凭事件回执写COMPLETED的问题：P4服务身份回读执行状态与结果引用并核对任务归属，失败则UNKNOWN且保留证据。新增4个真实Core迟到回执回归及14个读回失败/错绑用例。Core源码/权限/公共API、业务引擎及数据表均未修改；验证结果见p4/validation/PR6_FIX_20261113.md。

## 2026-11-13 · P4 本地适配交付收尾

56项联调重跑通过（0失败/错误/跳过，1条测试客户端弃用警告）；更新入口计数及浏览器历史验收说明，新增p4/validation/CLOSEOUT_20261113.md。用户要求最后收尾，沿用此前功能分支和Draft交付授权及技能包例外。go mod verify再次因固定依赖下载超时失败，未写作全部检查通过。本轮无业务引擎、接口或数据库变更；新增v2 Draft保留旧包，禁止合并main/上传Core/部署。API、架构、数据库文档沿用本轮既有内容，DOCS_NO_CHANGE。

## 2026-11-13 · P4 对最新 Core 的隔离复核

Core从f1c5117对比至e465139（70个新增可达提交、78个变更文件）。原P4首次53通过/1失败，失败为取消版本读取与0.2秒续租竞争；测试以锁协调控制取消前置条件，保留真实Core续租/取消行为。修复P4把Core5xx标签写成REJECTED的问题，新增故障注入验证503期间不落任务、恢复后同键仅一次。新增回执开启模式文件上传、回放、读回及确认门禁测试，更新默认Core基线。

最终56项P4测试通过；Core internal/core、cmd/core、internal/logging测试及go vet通过。go mod verify缺固定依赖缓存未通过，详见p4/validation/CORE_20261113.md。P4数据库、业务规则及前端未改，docs/DATABASE.md为DOCS_NO_CHANGE；Core未改/未上传，未连接真实公司系统，未更新旧远端包。

## 2026-11-11 · P4 五套本地 Core 合成验收候选（待独立审核）

最终本轮自动化联调54项通过，Rituals前端65项通过并构建。五套均有Core完成及摘要审计的代表性合成闭环；RAPIDO/哥伦比亚由原页面执行，Rituals由真实扩展接收合成渠道输入，ANF/碧柔由实际本机HTTP API执行并回看原页面。恢复哥伦比亚同版Pyodide资产与Rituals构建入口，增加7份资产SHA256及恢复脚本；不把资产缺失误称为业务源码缺失。修复哥伦比亚丢失任务query、适用渠道范围和UNKNOWN审计不得标success。临时登记清理/恢复完成；无真实商家数据、生产接入或main合并。

追加真实浏览器检查：RAPIDO从本轮目录装载后，用合成Excel经原调价页面、本机日志组件、P4 Native host和Core完成执行及审计回执。首次运行发现Native host未接受Chromium Windows的--parent-window参数，复现后修复并新增两项启动测试。RAPIDO页面闭环通过不代表其全部功能或其余四套界面已验收；仍未上传。临时登记与测试服务已清理。

排除安踏 POP；补齐 RAPIDO/哥伦比亚 C# 日志组件和构建脚本。增加原 HTTP 标准摘要与实际输入校验、三套扩展原保存流程的任务绑定及回报、Agent 领取/续租与 Core 完成确认、摘要审计的持久化重放。完成回执不明时要求协调，取消后拒收迟到结果；Rituals缺失渠道不能通过。验证仅隔离合成环境，确切计数见 p4/validation/STATUS.md；真实插件装载验收未完成，未推送、未创建 Release、未改 Core。历史39/33项记录不作为本轮最终计数。

## 2026-11-05 · V1.0 文档基线
新增 AGENTS、README、应用技术文档和 .gitignore。无业务代码、数据库变更或部署。验证记录见初始化交付报告。

## 2026-11-05 · OPS_PLATFORM_GOVERNANCE_REMEDIATION_V1（待 PR 审核）
补齐全局 AGENTS 完整正文的八步必读链、Private 读取失败阻断和阶段/授权核对；同步 README。无业务代码、无部署、无项目阶段提升，文档仍为 DRAFT。

## 2026-11-09 · OPS_PLATFORM_GOVERNANCE_ALIGNMENT_V2（PR #1 待复审）
修正 AGENTS、README 和应用架构文档的当前权威链接为文档中心 main 上的 V1.1；同步 BASELINE / CONFIRMED_BY_USER，DEVELOPMENT 与 RELEASE 均 NOT_GRANTED。保留八步实读链、Skill 固定包门禁与证据授权；静态检查不等于业务运行验证。验证范围为权威链接、阶段与阅读链、完整/增量 diff、空白和敏感信息检查，实际结果见本轮交付报告。仅治理文档，不修改 PR #2、文档中心、业务代码或项目阶段；无业务运行测试、部署或合并。

本轮实际验证：统一文档静态检查 686 项 PASS，包含六仓历史问题复现、V1.1 main 目标/锚点实读核对、阶段/授权一致性、八步链、修改范围与敏感特征检查；增量及完整 PR diff 的 git diff --check 均 PASS。业务 T1-T4 运行测试未执行，部署/LIVE 未开始；此结果不代表最终 ChatGPT 复审通过。

## 2026-11-06 · OPS_PLATFORM_V1_1_FULL_ARCHITECTURE_ALIGNMENT（文档候选）

将当前架构与治理阅读引用指向文档中心 V1.1 候选，登记用户“全部代码未开发”的真实现状及协议未冻结/阶段待确认；补充本应用 Runtime/资源/业务职责边界和实现前置。未复制全局架构/Skill，未修改 ADR、业务代码、数据库或部署；业务实现 NOT_STARTED，T1-T4 NOT_TESTED。
验证：Python 标准库静态检查 PASS（7 份 Markdown 元数据、37 项相对/候选路径及锚点）；git diff --check PASS，仅修改 Markdown。候选链接按本地文档中心内容核验，远端存在性由主 agent 推送后单独回读。未运行应用或业务测试，文档检查不能替代集成或 LIVE。提交与 PR 由主 agent 完成后绑定交付记录。

DOCS_NO_CHANGE：docs/DATABASE.md 保持原字节；本轮没有 P1 表、索引、迁移或数据库边界变更。

## 2026-11-06 · BASELINE 与执行协议方向澄清

用户明确当前阶段为 BASELINE：先评审并冻结契约，再决定开发范围；采用 V1.1 正文 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER 与 payload_ref。更新当前入口、API 和开发说明中的过时阶段/枚举待裁决表述；细化 schema 仍为 DRAFT / NOT_FROZEN，未授予 DEVELOPMENT 或发布权限。历史治理和先前本轮条目保留。无业务实现、ADR、数据库或部署变更；T1-T4 仍 NOT_TESTED。验证：21份 Markdown（本仓7份）元数据检查 PASS；本仓 37 项相对/候选路径与锚点检查 PASS；git diff --check PASS；历史 CHANGELOG 原条目保留检查 PASS；当前状态过时表述检查 PASS。候选链接按本地文档中心核对，不冒充远端验证。


## 2026-11-06 · Envelope 有限冻结状态同步

按用户批准同步协议1.1-draft.1的 Envelope 结构有限冻结，引用中央唯一冻结记录、Owner 登记、消费者确认矩阵及剩余门禁。ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH/LEASE/DATABASE/B2_SECURITY=PENDING；CONSUMER_CONFIRMATION=PENDING。岗位已指定，实际姓名 OWNER_UNCONFIRMED，未代替任何负责人或消费者签署。保留历史条目，未改已审核协议文件或扩展冻结至 ARM 新 API/运行语义；当前 BASELINE，无业务开发、ADR、数据库或部署变更，T1-T4 仍 NOT_TESTED。

验证：本仓7份Markdown元数据、51项相对/中央候选路径及锚点检查PASS；git diff --check PASS；历史CHANGELOG原条目保留检查PASS；原已审协议文件SHA256仍为271ee042688d391745decb15b270e60ddae3576e637ccbdc1ddc3b4c55e46feb。候选路径仅按本地文档中心核验，远端回读另报。

## 2026-11-09 · OPS_PLATFORM_V11_PR2_REBASE_ALIGNMENT（PR #2 待独立复审）

PR #1 已合并。本轮将原治理基线之后的 3 个 V1.1 独有提交 rebase 到最新 main，逐块解决阅读链、日期、阶段及变更记录冲突；保留 main 的治理规则及历史记录，未重复重放治理提交。文档中心 PR #3 已合并，当前引用改为其 main 的 V1.1 权威设计基线；本应用 PR #2 仍未合并。保留三执行目标、payload_ref、Envelope 有限结构冻结及剩余运行门禁，不改变业务/API 实现或消费者批准状态。

验证范围：完整 main→HEAD 文档 Diff、元数据、文档链接/锚点、main 治理规则保留、变更范围、敏感特征及 git diff --check；本轮静态检查结果见交付报告。历史日志中的阶段待确认、候选分支和未冻结描述仅记录当时状态，当前以本文档后续记录及文档中心 main 为准。docs/DATABASE.md 无结构或归属变化，DOCS_NO_CHANGE。产品 T1/T2/T3/T4=NOT_TESTED；LOCAL_BUILD=NOT_STARTED；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。当前仍 BASELINE，无 DEVELOPMENT/RELEASE 授权。

## BIORE_WEB_REVIEW_V1 · 碧柔网页复查与工具分发

新增真实上传、规则预览及冻结、任务恢复、设备租约校验、结果回执与后台归档入口，支持两个员工组件的受权下载。沿用本机 v1 接口和 P4 归档台账。已在隔离环境运行网页上传、工具目录完整性、Core 文件传输与归档恢复回归，共 18 项通过。真实员工、NAS 与 SIT 验收待执行。

员工程序与插件升至 0.5.24。受管 Windows 助手自动领取远程任务、本地导入冻结原表并启动现有采集器，按任务上传报告和证据包。测试使用独立 P4 与本机存储，同一任务重试只保留一个采集批次，缺乏渠道证据时仍可生成待确认报告。两份品牌 ZIP 经过本地授权接口下载及哈希核验，解压后的 EXE 自检与插件清单检查通过。

## 2026-11-25 · P4_PORTABLE_REVIEW_SESSION_V1

复用 P4 Windows 发行工具，增加 Portal 的任务启动链接和本次短期授权换取流程。员工端会校验品牌、应用、任务和授权时限。现有执行端启动方式保留。本地测试覆盖授权等待、挑战校验、过期和启动其他任务的拒绝。员工在 SIT 的真实业务验证待执行。

## 2026-11-25 · P4_PORTABLE_REVIEW_SESSION_V1 完成回执

复查任务的短期授权分支在 Core 结束事件前核对 P4 已持久化的业务结果与归档文件。网络断开后只续传原事件或原结束证据。Core 返回待核对时保留本机接续记录。合成回归覆盖回包丢失、归档不一致、无效租约及既有执行端兼容。

## 2026-11-25 · P4_PORTABLE_REVIEW_SESSION_V1 停止证明

P4 为短期复核验证受信工具的停止签名和当前任务归档，并在结束事件前取得 Core 持久回执。员工端在释放前使用相同证据恢复。本地合成验证覆盖 ANF/HCO 启动范围、旧 BAPE V24 挡住短期启动、错误签名及 Core 应答丢失。真实签名者发放、SIT 全链与物理停止证据留待员工机和服务器验证。
