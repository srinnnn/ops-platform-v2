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

## 公共版本范围 / Public scope

当前只保留 [P1 公共服务、P2 独立工作台、P3 只读入口及 P4 本机协调](../README.md)。旧版试点授权、专属计算、停止证明、依赖版本和验收缺口见[历史原件 / Historical source](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md)。当前结果按[本机验证说明](V2_LOCAL_VERIFICATION.md)另验。

The following entries are historical. Consult the pinned revision for project-specific changes and outstanding evidence. Repeat current verification independently.

## 2026-11-27 · 正式镜像输入 / Formal image inputs

核验 P1/P4 离线包和底座兼容包。正式入口要求显式配置，隔离测试配置由调用方挂载。本次补充安装前校验和宿主机预检。

The formal image requires explicit configuration. Isolated tests may mount a fixture. Host preflight checks the three named build contexts, and the Dockerfile checks P1 inputs before the first package installation.

## 2026-11-26 · Functions 系统验收镜像 / Functions system acceptance image

增加独立 Linux 验收镜像和进程入口。镜像复用 P1/P4 共用监听器、P3 只读预览与 P2 Core 工作台。Windows 原生进程用实际 Core `65026ca` 验证 P2 员工鉴权、跨品牌拒绝、CSRF 拒绝和合成货盘切换读回。同提交三容器运行由隔离系统验收作业记录。

Added the isolated Linux acceptance image and launcher for the existing P1/P4 listener, P3 preview, and P2 Core workbench. Native Windows verification used actual Core `65026ca` to check P2 employee grants, cross-brand and CSRF denials, and synthetic board selection with readback. The system acceptance job records the same-revision three-container result.

## 2026-11-26 · P3 只读预览共用入口 / Shared P3 read-only preview

共用 Functions 入口可通过显式环境配置启用 P3，只读预览默认关闭。原 WSGI 和共用 ASGI 入口沿用相同的路由、Core 员工授权、Origin/CSRF 检查和预览流程。ASGI 读取请求时执行 2 MiB 上限及声明长度校验。原试点样本和执行结果见[当时记录](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md#L37)。

The shared listener added opt-in P3 read-only previews. Both adapters retained the authorization and same-origin checks. The ASGI adapter limited JSON to the declared size and 2 MiB.

## 2026-11-26 · V2.0 Functions 迁移候选 / V2.0 Functions migration candidate

登记 P1/P4 组合的固定离线构建输入、容器配置挂载和各业务域的本地验证入口。P4 使用合成工作簿代替原数据夹具。Windows Python 3.12 中，P1 12 项、P4 53 项、P2 23 项、P3 10 项通过。临时回环 P3 兼容探针通过，验证共享监听器上的运行路径和 Core 权限校验。

Recorded the pinned offline inputs, mounted site configuration, and isolated domain verification. Windows Python 3.12 passed 12 P1, 53 P4, 23 P2 and 10 P3 tests. A temporary loopback P3 probe verified routing and authorization through a synthetic Core permission service. The probe retains zero writes.

此前 staging 的 P4-only 镜像构建和合成启动通过。此前 P1/P4 组合离线镜像构建通过，Docker 宿主故障使组合启动未验证。当前工作树将 P4 二进制改为外部固定输入并移除环境专用默认值，目标定义还需重新构建验证。P2 与 P3 的正式组合部署仍需验证。

The earlier staged P4-only image built and ran with synthetic credentials. The earlier P1/P4 image built, and a host failure blocked runtime verification. Rebuild the current checkout to verify its externalized inputs. The four-domain release remains pending.

## 2026-11-25 · 原试点的停止与归档 / Pilot closure and archives

原试点按任务和店铺核对可信签名、租约、归档和 Core 持久回执。未部署、未验收的范围保留原状态。具体条件与配置见[原始登记](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md#L51-L112)。

The pilot required trusted stop evidence, lease and archive checks and a committed Core receipt. Its deployment and acceptance status remain as recorded.

## 2026-11-24 · P4_OWL_SCA_FIX 依赖安全更新

P4 Linux 离线镜像使用 AnyIO 4.16.0、certifi 2026.11.20。P4 本地测试锁定 pytest 9.1.1。相关专项的测试与跳过项见[原记录](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md#L115)。

Alpine 系统 CA 包同步升级至 20261020-r0，移除受影响的 emSign ECC Root CA - G3。系统 TLS 客户端和 Python 应用均使用已更新的信任库。

构建 #14 的基础层含有 FreeType 依赖的系统解码库 brotli-libs 1.0.7-r5。P4 改用公司 Alpine 3.22.1 基础镜像，使用同一 Alpine 分支签名的 1.1.1-r0 离线升级该库。新版底座统一使用 Alpine 签名的 Python 3.12.16 和 musllinux pydantic-core，以修复原 GNU Python 构件在新底座启动时退出的问题。APK 与 Python wheel 共用 SHA-256 清单。Bee 归档健康容器中的 Python 和系统组件清单。

Bee 构建在同一容器通过健康检查后，随镜像摘要归档 Python 发行包和 Alpine 安装包记录，供 OWL 核对 HTTPX 可选 Brotli 依赖的实际安装情况。

## 2026-11-19 · P4 隔离文件归档

文件按任务和角色保存稳定操作号，核对授权、回执和读回。响应丢失后沿用原操作号，逐份核实暂存原件与输出。原传输方式和业务范围见[当时记录](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md#L123-L137)。

## 2026-11-17 · P4 插件绑定与启动前核验整改

原本机执行保留待协调记录。绑定、标准摘要、任务归属及完成状态需要与 Core 核对，超时不清除标记。重启测试不能代替物理停止证据。

## 2026-11-16 · P4 本地启动保护

增加续租失败与本机、扩展启动竞争的同步点回归，以及 runtime 启动保护和原 HTTP 工具创建前的再次检查。此项处理已观察到的本地失败，不证明启动准入之后租约持续有效或工具已物理停止；真实身份与运行契约保持待确认。验证与固定版本见本次交付记录。

创建请求与失败登记短时串行，轮询不持锁。调用前再次核对原任务、租约及本地状态。实际启动和停止条件仍以[原测试范围](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md#L149)为准。

## 2026-11-13 · P4 启动租约修复

修复初始 RUNNING 事件迟到回执被当成启动许可：分别在本机适配器调用与扩展入口之前回读执行状态与租约，失败进入 UNKNOWN。新增过期、取消、错绑及读回失败回归；不变更 Core API、Envelope 或数据库。正式身份、完整运行契约及分布式取消仍待独立验收。

## 2026-11-13 · PR #6 冲突与完成态整改

合入main 346dc5a，保留P1源码及六份共享说明的双方增量。修复execute_assignment/finalize_external仅凭事件回执写COMPLETED的问题：P4服务身份回读执行状态与结果引用并核对任务归属，失败则UNKNOWN且保留证据。新增4个真实Core迟到回执回归及14个读回失败/错绑用例。Core源码/权限/公共API、业务引擎及数据表均未修改；验证结果见p4/validation/PR6_FIX_20261113.md。

## 2026-11-13 · P4 本地适配交付收尾

56项联调重跑通过（0失败/错误/跳过，1条测试客户端弃用警告）；更新入口计数及浏览器历史验收说明，新增p4/validation/CLOSEOUT_20261113.md。用户要求最后收尾，沿用此前功能分支和Draft交付授权及技能包例外。go mod verify再次因固定依赖下载超时失败，未写作全部检查通过。本轮无业务引擎、接口或数据库变更；新增v2 Draft保留旧包，禁止合并main/上传Core/部署。API、架构、数据库文档沿用本轮既有内容，DOCS_NO_CHANGE。

## 2026-11-13 · P4 对最新 Core 的隔离复核

Core从f1c5117对比至e465139（70个新增可达提交、78个变更文件）。原P4首次53通过/1失败，失败为取消版本读取与0.2秒续租竞争；测试以锁协调控制取消前置条件，保留真实Core续租/取消行为。修复P4把Core5xx标签写成REJECTED的问题，新增故障注入验证503期间不落任务、恢复后同键仅一次。新增回执开启模式文件上传、回放、读回及确认门禁测试，更新默认Core基线。

最终56项P4测试通过；Core internal/core、cmd/core、internal/logging测试及go vet通过。go mod verify缺固定依赖缓存未通过，详见p4/validation/CORE_20261113.md。P4数据库、业务规则及前端未改，docs/DATABASE.md为DOCS_NO_CHANGE；Core未改/未上传，未连接真实公司系统，未更新旧远端包。

## 2026-11-11 · P4 本地合成验收候选（待独立审核）

历史项目的用例、原版测试结果、限制和待审范围见[原始记录](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md#L169-L175)。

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

## 2026-11-25 · P4_PORTABLE_REVIEW_SESSION_V1

复用 P4 Windows 发行工具，增加 Portal 的任务启动链接和本次短期授权换取流程。员工端会校验品牌、应用、任务和授权时限。现有执行端启动方式保留。本地测试覆盖授权等待、挑战校验、过期和启动其他任务的拒绝。员工在 SIT 的真实业务验证待执行。

## 2026-11-25 · P4_PORTABLE_REVIEW_SESSION_V1 完成回执

复查任务的短期授权分支在 Core 结束事件前核对 P4 已持久化的业务结果与归档文件。网络断开后只续传原事件或原结束证据。Core 返回待核对时保留本机接续记录。合成回归覆盖回包丢失、归档不一致、无效租约及既有执行端兼容。

## 2026-11-25 · P4_PORTABLE_REVIEW_SESSION_V1 停止证明

原短期复核要求验证受信工具的停止签名、当前任务归档和 Core 持久回执。释放前核对同一证据。错误签名、响应丢失和旧版本拒绝见[原验证范围](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/CHANGELOG.md#L228)。真实签名者发放、现场全链及物理停止仍需独立证据。
