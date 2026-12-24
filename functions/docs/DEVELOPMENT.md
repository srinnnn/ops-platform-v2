---
document_id: OPS-P1-DATA-DOCS-DEVELOPMENT-MD
title: "开发流程"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-17
maintainer: "待用户指定（角色：ops-p1-data 文档维护负责人）"
applications: "ops-p1-data"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 开发流程

使用 `scripts/verify-offline-inputs.py` 核验宿主机的三个受控包目录。正式镜像入口要求选择 SIT profile 或显式传入挂载配置。详见[镜像就绪报告](../../docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md)。 / Use the host preflight for the three controlled package inputs; start the formal image with a supported SIT profile or explicit mounted configuration.

V2 无容器回归、固定离线输入、共用 P3 配置及容器入口见 [V2 本地验证与离线构建](V2_LOCAL_VERIFICATION.md)。 / See the [V2 verification guide](V2_LOCAL_VERIFICATION.md) for the local suites, pinned build inputs, and shared P3 configuration.

使用 `Dockerfile.integration` 构建同提交系统验收镜像。启动器为 `delivery/integration/run.py`，采用 Core 测试夹具及 Portal 的验收证书。见 [系统验收构建和端口](V2_LOCAL_VERIFICATION.md)。 / Build the same-revision acceptance image with `Dockerfile.integration`. The launcher takes the Core fixture and Portal acceptance CA. See the [verification guide](V2_LOCAL_VERIFICATION.md) for build and runtime commands.

上海 SIT 的碧柔镜像启动方式、Bee 变量和构建检查见 [P4 Bee 镜像构建](../delivery/p4/README.md#网页复查候选配置)。

P4 轻镜像使用 `delivery/p4/runtime/SHA256SUMS` 和同目录的离线 APK、wheel。Bee 启动配置的 P4 回环验证由 `delivery/p4/smoke-first-pilots.py` 执行，配合 `delivery/p4/first-pilots-ci.json` 合成范围以及隔离环境中的独立测试凭据。它覆盖匿名鉴权及 BAPE multipart 解析。实际 SIT 需使用正式登记范围。

碧柔 P1 单日报的 Core 工作区配置见[日报服务说明](https://github.com/srinnnn/ops-platform-v2/blob/d988dd04c17f629c8c5d39a0dc6025058760c212/functions/biore-daily-report后端/README.md#单日报任务保存到-core)。`tests/unit/test_core_daily_workspace.py` 使用合成 Core 模拟输入或结果已提交但响应丢失，核对新 worker 沿原任务恢复和授权下载。

## 2026-11-19 P4 文件归档

2026-11-23 依用户指示开发碧柔本地服务归档适配，以 Core 联调登记 V0.3 的已确认语义驱动模拟传输。定向测试入口见 [P4 归档说明](../p4/README.md#碧柔服务归档本地联调)，真实服务身份和报文由 SIT 联调确认。

按用户指定继续实现碧柔员工端到 P4 的本地文件交接，在 `P4-core-integration-v1` 形成评审提交。定向场景从碧柔原工具生成证据包，通过本地 HTTP 处理器交接并恢复丢失响应，再驱动服务端归档。[运行和测试方式](../p4/README.md#碧柔员工端文件交接)

五套工具在独立 P4 工作树继续本机合成适配，以 Core `8f1a9cd` 运行隔离文件验证。受控浏览器场景使用临时扩展目录和临时 Native Host 注册。各工具启用、验证命令和公司环境前置条件见 [P4 归档验收](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/validation/FILE_ARCHIVE_20261119.md)。

## 2026-11-17 P4 已知缺陷整改

用户明确要求完成已发现问题的 P4 侧整改，继续既有 DEVELOPMENT 本地合成、真实插件隔离验证与技能包任务例外。先用失败测试复现 Rituals 核验前未检查任务及 P4 Host 无回信挂起，再最小扩展原接线；哥伦比亚/Rituals 重启持久标记使用既有完成回读。P4 整组 127 项、最后改动定向 6 项、Rituals 85 项和构建通过，真实插件六场景通过；计数不跨组累加。复现入口见 `p4/integration/real_extensions/README.md`，限制与责任见 `p4/validation/P4_SIDE_FIXES_20261117.md`。不授予生产、合入 main 或 Core 修改权限。

2026-11-16 将本机 HTTP 工具创建交接与续租失败登记串行，轮询不持有交接锁；Native Host 对绑定 Core 的任务在 context 返回前读回并复核状态，Rituals 显式 `p4_task` 采集先取 context。旧 Native Host 合成配置须增加 `core_url`。扩展 URL 公布仍存在独立竞争，真实租约/运行契约、启动后停止、清理及围栏未确认；实际测试结果见本次交付记录。

本次用户明确要求修复 PR #6 启动租约问题；沿用 P4 本地适配任务的技能包例外。初始 RUNNING 迟到回执需读回状态和租约后才执行，负例使用隔离 Core；真实身份及完整租约契约仍待确认。本地验证结果另见本次交付记录。

## 2026-11-13 PR #6 复审整改

用户明确要求解决当前main冲突及租约过期迟到回执误报完成；沿用P4本地适配和技能包例外授权，DEVELOPMENT范围，不授予合并main或生产权限。合入main 346dc5a，六份共享文档保留P1及P4内容，P1源码/现有workflow原样继承。先用真实隔离Core四个用例复现误报，再修正两条完成路径，增加读回不匹配/超时/未配置确认客户端的覆盖。验证命令沿用p4/integration/run_validation.py；完整结果见p4/validation/PR6_FIX_20261113.md。旧Draft附件绑定旧提交，不得视为此修复包。

## 2026-11-13 最新 Core 本地复核

继续本会话已经批准的P4五套本地合成适配及技能包例外，用户要求“最新代码拉下来…严格审查…模拟适配和上次一样”。Core来源固定e465139，保留旧f1c5117工作区，在独立本地工作树和临时构建副本检查；SQLite合成身份/文件/数仓，真实数据库配置清空。三个Core包测试及go vet通过，P4联调56项通过；go mod verify因缺少固定godbus/dbus/v5@v5.2.2缓存未通过，禁止写作全检查通过。本轮无部署、真实接入、远端推送或旧Draft更新。

## 2026-11-11 P4 本地专项

用户已批准五套 P4 适配、本地合成验证、通过门槛后推送一次功能分支，并明确本任务豁免缺失的 software-delivery-control 1.6.3 包门禁；不改总规则，不部署/合并 main。运行命令与证据见 ../p4/README.md 和 ../p4/validation/STATUS.md。Core固定 f1c51175a0c5a75b1701a0b9f6ca7d43f0ec6b99，由 git archive 在临时目录编译夹具；原 Core 不修改、不上传。真实浏览器插件装载验证未通过前，不标记完整适配或推送。P1历史阶段记录不扩展至本次明确授权的P4专项。

1. 按 AGENTS 阅读中心资料与本应用文档。
2. rg 搜索现有业务项目、依赖、模型和测试，优先复用。
3. 确认事实、接口、权限、数据与成功标准，未知关键项 BLOCKED。
4. 明确最小范围；Bug 先测试复现。
5. 最小实现、相关测试、diff 与复杂度检查。
6. 更新文档和适用 ADR，交付真实结果。

本仓库目前无运行时、依赖清单或测试框架，不提供虚假的安装/启动/测试命令。本轮不创建 Actions；后续新增需要授权。

用户已确认本项目所有代码尚未开发；当前没有可迁移的本项目旧代码或已上线版本。技术栈、适用契约与阶段准入确认后，再按授权范围开展业务实现。

## V1.1 实施前置

读取 [适配矩阵](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/alignment/V1_1_ARCHITECTURE_COMPLIANCE_MATRIX.md) 和 [统一协议差异与风险](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/alignment/V1_1_GAP_AND_RISK_REGISTER.md)；当前按已确认 BASELINE 阶段先细化/评审/冻结契约，再确认技术栈与首个获准开发切片，不继续追查不存在的本项目旧代码。只有适用契约/阶段与关键依赖明确后才开展实现；外部环境、真实登录/下载/写入和生产部署仍分别授权。
本轮仅文档变更；无依赖安装、构建、应用启动、业务测试或运行环境配置，不提供虚假的命令或 PASS。

## 2026-11-06 用户澄清：BASELINE 与协议方向

当前阶段为 BASELINE：先评审并冻结契约，再决定开发范围；尚无 DEVELOPMENT/发布授权。执行目标采用 V1.1 正文 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER，并使用 payload_ref；Envelope 结构已获用户有限冻结批准（协议 `1.1-draft.1`），ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH_STATUS=PENDING；LEASE_STATUS=PENDING；DATABASE_STATUS=PENDING；B2_SECURITY_STATUS=PENDING；CONSUMER_CONFIRMATION=PENDING。运行语义和 ARM 新 API 草案仍待分别评审，不授予业务实现或临时浏览器真实登录权限。


有限冻结范围和精确身份以 [ENVELOPE_FREEZE_RECORD](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/ENVELOPE_FREEZE_RECORD.md) 为准；保持原已审核协议文件不变。按 [REMAINING_CONTRACT_GATES](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/REMAINING_CONTRACT_GATES.md) 继续澄清运行语义和责任人/消费者签署，不能将结构冻结自动转成业务开发、真实登录或发布准入。

## 碧柔网页联调

从仓库根目录运行 `python -m pytest -q p4/tests/test_web_review.py p4/tests/test_web_toolkits.py p4/tests/test_biore_archive_worker.py p4/tests/test_core_service_files.py`，测试使用临时 SQLite、生成的 XLSX、隔离身份和归档传输。容器运行依赖见 delivery/p4/runtime/SHA256SUMS，本机测试还需要 pytest。真实 Core、员工浏览器、NAS 和 Bee 发布由员工在批准的 SIT 环境验收。

三端共用隔离样例为 `p4/integration/fixtures/biore-web-review.xlsx`，SHA-256 为 `78a3a223d66cdaa6476ac21dc16c6413a8a5d1010e4e9bc52b4a7a53af4a0b06`。前三个商品的表内价格公式预期为一致、差异、一致。没有浏览器证据时渠道结果均应待确认。运行 `p4/tests/test_web_employee_flow.py` 与 `p4/tests/test_web_device_worker.py` 可验证分离存储的网页/员工端交接、结果和归档重试及丢失关闭回执后的恢复。

`test_web_employee_flow.py` 同时覆盖存量链路和 Core 文件存储链路。新链路从选表创建任务开始，验证确认前禁止派发、Core 响应丢失后按同一操作 ID 找回原表与结果回执，并查询 SQLite 确认未持久化文件字节。

员工 SIT 验收从顶部「品牌工具集 → 按品牌找工具 → 碧柔」开始。选择试点有权的测试商品，记录网页与员工机同一轮的原表 SHA、任务号、计划号、采集批次、已知实配差异和缺证项。报告出现后核对千牛与 OMS 各自的证据。记录两个独立 file_id，按员工权限跨 Core 副本取回并核对大小及 SHA。登记三仓提交、工具版本、Bee 版本及实际环境。Core 必须接入真实设备发行、注册与关闭证明，并为员工启用碧柔执行/文件权限。部署侧配置 NAS 挂载点及品牌工具包目录。

## 复查任务持久化迁移盘点

对旧 `tasks.sqlite` 的一致性副本运行 `python -B p4/validation/inventory_biore_workspace.py <副本路径>`。工具以只读事务统计碧柔网页任务、任务状态、冻结清单缺失项、归档回执、待补传文件及本地暂存数据，输出聚合数量。没有初始化网页表的数据库会明确报告该状态。出现部分表或任务归属不一致时返回失败。

目标环境切换前先停写，保存一致性副本和盘点结果。用 `python -B -m p4.validation.import_biore_workspace <副本路径>` 只读校验待迁移数据。合格的任务已使用 Core 归档，具备原始任务 ID 和幂等键，且没有需要补交的旧本地文件。旧本地文件、待清理归档作业、来源或回执不一致会停止导入。

批准切换后，在具备授权工作负载凭据的运行环境追加 `--apply --core-origin <Core HTTPS origin>`。工具先校验 Core 文件回执和目标任务冲突，再按原 ID 和幂等键导入。若未收到响应，用同一份副本重跑。已有相同记录会通过核对，不覆盖不同记录。确认后才启用新版 P4 写入。功能层通用持久化规则见 [ADR-023](https://github.com/srinnnn/ops-platform-docs/pull/31)，碧柔是首个迁移对象。

运行 `python -B -m pytest -q p4/tests/test_inventory_biore_workspace.py p4/tests/test_import_biore_workspace.py` 验证合成库的只读盘点、重复导入、品牌隔离和冲突拒绝。

## P4 复查授权与历史组件

运行 `python -B -m unittest p4.tests.test_portable_review -v` 验证原任务授权回执校验和任务范围隔离。[旧桌面打包器](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/functions/delivery/p4/package-pilot-desktop.py)与[浏览器关闭回执联调](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/functions/p4/integration/test_collector_stop_http.py)只在原版环境下核对。历史联调仍需原有浏览器、锁定依赖和隔离数据。当前候选保留服务端关闭回执、原单恢复和跨范围拒绝测试。

结束态回归运行 `python -B -m unittest p4.tests.test_portable_completion -v`。用合成 Core 事件回执复现结束事件和结束证据回包丢失，核对原事件编号及同一份证据的重试，覆盖结果摘要不符与租约失效。

ANF/HCO 本机工具由受控启动配置设置 `ANF_P4_STOP_SIGNERS_JSON`。配置以 `anf`、`hco` 为键，各项含 `brand_id`、`key_id` 及 `key_file`，后者为单独提供的绝对路径，文件中是未补齐的 base64url 编码的 32 字节密钥。两个品牌使用不同密钥。安装包、员工执行端和普通网页使用的归档 Bearer 均分开管理。使用工具原有的专用 Chrome 配置，成功复查收尾时关闭该专用浏览器会话，下一次可通过同一配置重新启动。

运行 `python -B -m pytest -q p4/tests/test_anf_stop_receipts.py`。用合成工作簿模拟业务状态先结束、浏览器关闭阻塞和关闭抛错，覆盖两品牌、签名校验、错误围栏、重复请求和工具重启。用于 SIT 的签发密钥需要由受控工具进程以独立身份读取，并验证员工和员工执行端无法读取该密钥。

## 短期复核的停止证明配置

`OPS_P4_STOP_PROOF_TRUST_JSON` 为信任配置列表。每项含 `key_id`、`brand_id`、`application_id`、`store_id`、`secret_env`。该店铺须已配置为 P4 复核试点。密钥由运维按品牌与签名端配置，配置名采用 `OPS_P4_*_STOP_PROOF_SECRET`，值为 32 字节密钥的无填充 base64url 编码。独立签名者配置只供受控工具与 P4 服务使用。实际线上配置需要受控密钥供给及独立运行验证。

隔离回归使用 `python -B -m unittest p4.tests.test_p4_stop_proof p4.tests.test_portable_completion`，覆盖错签名、租约隔离、归档验证、Core 回执重放、本地能力门禁及处置等待。

上海 SIT 共享容器的开关和健康读回见 [首批试点配置](SIT_FIRST_PILOTS.md)。本地运行 `python -B -m pytest p4/tests/test_first_pilots_profile.py` 验证默认健康接口兼容、只读配置检查、范围覆盖和启动门禁。

BAPE 受控侧车使用 `P4_BAPE_STOP_SIGNER_JSON`，包含 `brand_id`、`store_id`、`key_id`、`key_file`。密钥文件由受控侧车进程独立读取，使用和 P4 验证侧一致的无填充 base64url 编码。设置独立目录并保留本机访问 Bearer 配置。工具对已批准的 V24 SIT 发行清单执行原校验。设置 `P4_TEST_V24_RELEASE` 和 `P4_TEST_V24_FIXTURES` 后运行 `python -B -m pytest p4/tests/test_bape_v24_combined.py`，覆盖固定模式、短期模式和浏览器关闭失败。
