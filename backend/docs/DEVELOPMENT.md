---
document_id: OPS-CORE-DOCS-DEVELOPMENT-MD
title: "Core Go开发与整改规则"
version: V0.2-GO
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-20
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019 APPROVED；ADR-004至ADR-014、ADR-018 DRAFT；双数据库正式门禁独立"
---

# Go开发与整改

基础版可设置 `historical_review_access`，其中 `service_id` 和 `scopes` 内的 `brand_id`、`application_id` 取自已批准的旧复查配置，与两个 Core 副本的注册配置一同核对。启用需要已执行 `0010_service_task_bindings`。已有 HA 登记时，启用属于配置变更，使用经批准的配置续登记流程。本地验证使用 `go test -tags baseplatform ./internal/core -run TestBaseHistoricalReview -count=1`。

员工预登记的后端回归可运行 `go test ./internal/core -run 'TestSuperadminUACEnrollmentThroughLogin|TestEmployeeLoginWithOperationReceipts' -count=1`。前者使用本地 TLS 身份服务及不同会话核对管理员写入、CSRF、冲突回滚和目标员工首次登录，后者验证启用操作回执的部署中的写入和重试。Portal 对接字段见[员工 UAC 登录名预登记](API_CONTRACT.md#员工-uac-登录名预登记)。

## 当前开发与构建入口（2026-11-16）

当前源码基于已合并 PR #38 的 main；迁移链为 `0001_core_go` 至 `0008_audit_dashboard`。Go 最低版本为 1.26.0，BEE 使用运维预装的稳定 Go 1.26.x，依赖由 go.mod / go.sum 锁定。技术选型 M0 和下文旧任务中的 Go 1.27、禁测、单阶段迁移及 Draft 状态均按各自记录日期理解，不能覆盖当前源码和本轮授权。运行数据库迁移及外部接入仍须按对应环境独立批准。

本地编译和隔离回归复用仓库命令；BEE 由根目录运维标准 [Jenkinsfile](../Jenkinsfile) 在公司 Jenkins 主机编译，再调用 Dockerfile 打包并推送公司镜像，版本读回单独验收，详见本文末尾“BEE 镜像构建”。GitHub 与公司 GitLab 应核对同名分支的完整 SHA，合并前后分别核对，不能把功能分支推送当作 main 已更新。

## 历史开发批次与证据入口

以下 M5、M8、静态整改及后续各批次记录描述其执行当时的范围和证据。保留历史限制与结果用于追溯；实际开发按当前目标卡、中心授权和后文现有功能说明执行。

M5本轮入口：`go test -count=1 -timeout=120s -run 'TestHATwoIndependentProcesses|TestTwoReplicaLoopbackLoadBalancerFailover|TestSyntheticBalancerNeverRetriesForwardedWrites' -v ./internal/core`。只使用本机两独立测试二进制进程、临时SQLite及loopback LB，清空两个真实数据库配置环境变量。子进程仅由测试创建/停止/Wait；不部署生产LB或真实资源，不盲重放被上游受理的请求。详见[TWO_REPLICA_INTEGRATION_REPORT](TWO_REPLICA_INTEGRATION_REPORT.md)。

M8工具单测：`python -B -X utf8 -m unittest discover -s scripts -p test_check_delivery_evidence.py -v`，仅标准库/本地临时目录和合成Git夹具。生产业务后端仍Go。`scripts/check_delivery_evidence.py`仅读取受审清单、证据和本地Git祖先，无网络/测试/部署/合并副作用；有效但前置未完成返回3/BLOCKED，不伪造PASS。入口和记录字段见[综合验收准备](COMPREHENSIVE_ACCEPTANCE_V1.md)。

按 software-delivery-control 1.6.3、[AGENTS](../AGENTS.md) 和 [唯一目标卡](OPS_CORE_BACKEND_V1_CHARTER.md) 执行。每次实读中心 main 的阶段、授权、ADR 和适用契约；资料不可读时停止依赖它的工作。当前 DEVELOPMENT / GRANTED 不等于 RELEASE 或真实外部接入批准。

Core 采用 Go，P1-P4 采用 Python，Portal 仅前端，依据 [ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-019.md)。早期工具链和依赖选型见 [M0](M0_GO_TECH_SELECTION.md)，当前 Go 1.26 与 BEE 构建要求见本文末尾。不要把历史开发机缓存、盘符或 PATH 作为其他开发者的前提；本轮 BEE 可按锁定清单从批准的模块代理下载依赖，不自动安装工具链或升级依赖。

## 历史静态整改任务的禁执行范围

OPS_CORE_GO_BACKEND_REFINEMENT_V1 只允许文件阅读、静态代码/配置/文档审查及 Git Diff、merge、commit、push 和远端回读。不执行 go test、go vet、go build、go mod download、go run、依赖安装、数据库连接验证/迁移、SQLite 验证、UAC/OIDC 联调、API smoke、服务启动、Docker 构建、部署或生产操作。不会创建正式候选或准备任何数据库实例。静态审查不命名为测试或运行验证，不把上轮结果绑定到本轮 SHA。

Skill 固定 MANIFEST 身份及文件清单按字节做静态核对；本轮不执行包校验器、行为评估或其他测试程序。若发现包变更导致必须运行原校验器，停止依赖它的修改并报告 BLOCKED_SKILL_NOT_READY，等待新的明确范围。

## 配置准备规则（说明，非本轮执行步骤）

从两个同结构 JSON 示例选择一个，放入不跟踪的 config/local.json，填批准的隔离环境用户名、专属数据库名与 OS 凭据库引用。DSN 不含密码；PostgreSQL 查询参数只允许 sslmode/connect_timeout/application_name，不能用 password/passfile 旁路。一个实例只选一种引擎，无双写、无自动切换；SQLite 仅显式 test 模式。

storage_root 使用相对进程工作目录的 ./var/core/files；后续启动者须固定专属 CWD，也可明确配置获准绝对目录。不要把 config 文件父目录误当基准。该本地目录与 NAS 隔离，/var/ 不提交；不在本轮创建它。相对路径规则保持现有 files.go 行为，本次代码只补注释，不改变解析方式。

UAC 配置中 issuer/public_origin/redirect/logout_uri 留空，Client ID 和秘密引用为占位。IT 注册应用并批准实际 Discovery issuer、精确回调、退出 URI、Claim 与密钥策略后才能填充。原示例中的公司 SIT 域名不是批准证据。本轮不调用 Discovery、认证、刷新、退出或内省。

## 工程入口与将来验证

cmd/core 的 serve 默认 loopback8000；容器可通过 --listen 和 --allow-non-loopback 显式配置，见文末容器监听配置；OS 凭据库 service 名为 ops-core，秘密预置需批准流程。bootstrap-admin 要求已核实员工身份，cleanup-auth 处理到期引用；两者均不是本轮操作。公司 TLS、Nginx 路由、BEE 托管、Linux Secret Service/Windows 凭据容量须单独确认。

显式 migrate 与 serve 分离，只能使用专属空库；未知非空数据库拒绝初始化，已识别 0001_core_go 记录为 no-op。不能把该行为描述成完整 schema 身份验证或正式升级链。生产连接/迁移及自动删表恢复不获授权。

后续**只有新授权后**才准备隔离 MySQL/PostgreSQL 实例并运行真实矩阵；需要各自验证迁移、事务、唯一约束、领取/租约/账号锁、精度与 NULL。隔离测试结果不等于生产接入。最终构建应从干净固定提交生成并记录 patch 工具链/哈希，Linux 交叉编译不代表实跑；本轮不创建或重建任何二进制。

## Git 收尾与停止点

原功能分支从 0f98537 出发，以非快进 merge 同步 origin/main 9e4392a，保留双方历史。逐文件暂存，完整审查 diff 和敏感信息；用每命令 http.proxy=http://127.0.0.1:7897 推送原功能分支并回读远端 SHA。为遵守本轮禁止测试，Git 操作不触发 hooks 中的自动检查。不得 force push、直接写 main、合并 PR、修改其他应用。

代码/配置/文档整改与 Git 推送完成后立即停止，等待 ChatGPT 审查固定 SHA 的完整 Diff。LOCAL_BUILD=NOT_RUN，RELEASE_CANDIDATE=NOT_CREATED，PRODUCTION_DEPLOYED/LIVE=NOT_RUN；保留上轮产物和现场，不更新“当前已验版”指针，不自动清理。

## 历史 OPS_CORE_LOCAL_VALIDATION_V1

用户已明确授权以956e7bebdecc38e90a3a4179a4eb4d87919602c4为基线执行本地验证及必要修复；上述禁测描述仅属于历史静态任务。验证使用既有Go1.27.3和本地Module缓存；每次Go调用显式GOTOOLCHAIN=local、GOPROXY=off、GOFLAGS=-mod=readonly、CGO_ENABLED=0、GOOS=windows、GOARCH=amd64，不修改系统网络/代理或go.mod/go.sum，不执行tidy或下载。依赖缺失时停止并记录。

每次测试进程清空OPS_CORE_TEST_MYSQL_CONFIG和OPS_CORE_TEST_POSTGRESQL_CONFIG，确保真实数据库矩阵跳过。只用test模式SQLite、MemoryVault、临时目录和合成TLS OIDC；不读取系统真实秘密。新增loopback测试使用禁代理、拒绝跳转、有超时的HTTP client；fixture初始化和网络业务验证分开记录。正常停止测试服务器和独立二进制进程，不留后台服务。

命令与输出保存在本地验证交付目录：go test -count=1 -json -coverprofile=<临时文件> ./...；go vet ./...；go mod verify。覆盖率按Core包与全部包分别报告；没有测试的CLI入口不虚构单测覆盖，另由二进制和OpenAPI生成运行验证。每条PASS必须对应实际日志，不以静态审查或测试数量替代。

最终从固定commit的git archive隔离源码构建cmd/core和cmd/openapi，使用-trimpath/-buildvcs=false，服务二进制注入sourceCommit；构建产物不提交Git。生成器使用--output <临时目录>/openapi.json；生成文件和冻结schema副本分别与仓库原字节比较，未经审查不覆盖。记录工具链可执行文件及两个产物SHA256。

本轮不创建正式候选，不准备真实数据库实例，不运行公司身份、NAS、数仓或真实Worker/B2。源码、配置、API和数据库语义不因合成验证而获得生产批准。完成文档更新、必要修复和固定SHA验证后逐文件提交，通过指定Git代理推送/回读，然后停止等待ChatGPT独立审核。

## OPS_CORE_CONTRACT_GAP_REMEDIATION_V1

从审核基线0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7新建fix/ops-core-contract-gap-v1，原功能分支保留。当前任务允许必要本地测试与修复；历史任务的禁测和分支限定不作为本轮指令。沿用既有工具链、只读依赖与命令进程内禁下载设置，清空真实引擎测试配置，只使用隔离SQLite与合成测试。定向回归：go test -count=1 -run 'TestAuthDependencyClassification|TestRequireAdminMissingDisabledAndDependency' -v ./internal/core；之后go test -count=1 -json ./...、go vet ./...、go mod verify。OpenAPI生成至任务临时目录，比较后不覆盖已审核文件。

仅Core逐文件提交，指定代理推送并创建Draft PR，不合并/发布/部署/LIVE。新增管理读取必须先完成Owner/消费者/契约授权；当前只交付提案。本轮不准备真实数据库或启动独立服务，不更新当前已验版本指针，保留证据与旧交付。

## OPS_CORE_MANAGEMENT_READ_API_V1

基于远端main9f9d4282792ed6092db17f9f9df0a50aa9099f7e，feature/ops-core-management-read-api-v1独立分支。中心main640d85b的APPROVED契约/索引/专项Owner/Consumer均实读；不修改中心/Portal。Skill1.6.3固定manifest及原validator通过，完整162项测试159通过3跳过（主机不能创建symlink）无失败。

Go命令仍使用既有1.27.3 Windows/amd64、GOTOOLCHAIN=local/GOPROXY=off/GOFLAGS=-mod=readonly/CGO=0；每次清空真实MySQL/PostgreSQL配置入口，只运行SQLite/合成数据。定向go test -count=1 -run ManagementRead ./internal/core后全量go test -count=1 -json ./...、go vet、go mod verify；固定commit导出干净源码复验和编译。OpenAPI先生成临时文件，审核新增三路径后才更新仓库产物，冻结Envelope原字节不改。

新cursor只在同一App实例有效，5分钟/最多10000项，重复使用409；错误后重新第一页，不自动重放写入。测试和证据保留并逐文件提交、指定代理推送、回读SHA、Draft PR；不创建RC、不合并/部署/LIVE。

## OPS_CORE_DATABASE_PORTABILITY_HA_V1 本地操作

使用既有Go1.27.3，GOTOOLCHAIN=local、GOPROXY=off、GOFLAGS=-mod=readonly、CGO=0、Windows/amd64；不下载或改依赖。全量测试必须清空OPS_CORE_TEST_MYSQL_CONFIG/POSTGRESQL_CONFIG，只测隔离SQLite/合成身份。命令：go test -count=1 -timeout=120s -json ./...；go vet ./...；go mod verify；固定源码干净编译。TestHATwoIndependentProcesses用两个独立测试二进制子进程/独立pool，SQLite文件以WAL+busy_timeout+_txlock=immediate显式串行写事务；不是生产数据库隔离证据，不修改生产driver行为。fixture私有路由只编入_test.go，服务不包含；退出/故障只停止本轮启动子进程并wait回收。

配置保留database_driver名称，先选择MySQL或PG示例，秘密仅OS凭据引用；HA示例为config/ha.fragment.example.json非可运行正式配置。批准的隔离专属空库显式 --command migrate；不得用serve建表。已有0001按0002升级；未知/部分DDL错误保留现场不自动重试/drop。

HA准备流程（仅说明，真实操作需对应授权）：

1. 固定编译源码SHA并准备两个副本同版本二进制；先无ha片段配置，使用 --command database-fingerprint --config <非秘密配置> 输出指纹（不打开数据库/读凭据）。
2. 合入ha片段，填实际受审source/config/cluster/storage ID和指纹；通过批准OS凭据流程分别预置两个不同32字节base64密钥引用，不用环境变量/命令行明文值。两个节点共享相同引用配置和密钥材料，不复制Cookie/Profile。
3. 明确批准后单独 --command register-ha-contract --config <配置> 预登记。它需要0002且只允许首次唯一登记，已存在拒绝，不自动覆盖。后续 schema/source/config 变化须先停止旧副本并执行 migrate，再单独 --command renew-ha-contract 原地续登记唯一契约行；该命令在事务内先用 checkHASchema 校验 ledger 与实际表结构，未完成当前 schema 迁移或处于半迁移状态时拒绝，之后才锁定契约行。它不新建第二行，拒绝改变数据库指纹、cluster ID、签名指纹或加密指纹；密钥轮换需单独的逐条重加密流程。不允许绕过续登记直接启动新版本。
4. 两节点各自启动和health检查；serve只loopback，负载均衡配置与共享存储挂载不在本轮。live是进程活跃，ready及业务入口会重检DB/contract；配置不符或DB故障拒绝。
5. 按中央V1.1区分cursor故障：确定消费事务未提交时，依赖恢复后可重提原cursor；消费已提交而后续SELECT失败时从第一页取新cursor；提交结果UNKNOWN时先核实台账及owner，不猜测、不自动重放。UNKNOWN业务写仍按原幂等引用读回，不自动重放。显式cleanup-auth仅处理到期auth引用和cursor台账；不在GET清理。密钥不可用/密文认证失败不能降级本机Token。

真实数据库脚本 scripts/validate_database_portability.ps1 仅接受已批准隔离资源路径；数据库必须已存在，numeric loopback、ops_core_test_库、无inline password、业务表空。分别Engine mysql/postgres执行统一TestDatabasePortabilityIntegration；它会迁移并留合成证据，不创建/清空库。不得与旧TestRealDatabaseMatrix在同一非空库无差别运行，亦不得用SQLite或两个App组件测试代替两进程/真实引擎。真实实例/凭据未提供，本轮未执行该脚本连接。

## OPS_CORE_CURSOR_CONTRACT_ALIGNMENT_V1

当前管理读取依据中央已合并36c12d5067af2f6288642bb99a25ab9dc4f5daf9的V1.1 APPROVED，第十三节只允许消费下一页时写cursor_consumptions，其他业务/审计/幂等写和GET清理禁止。详见[同步验收](CURSOR_CONTRACT_ALIGNMENT_V1.md)与[API](API_CONTRACT.md)。本轮复用现有适配/Session/HA/事务，只显式化cursor校验顺序并增加边界测试，不新增公开接口、依赖、模型或迁移。

运行既有Go工具链的CursorContractV11定向测试、全量回归、vet/modverify及固定SHA Windows构建。OpenAPI无结构变化，仅静态对照实际路径/DTO/query及原字节，不运行生成器、不覆盖文件。临时合成SQLite单元测试调用CleanupAuth方法验证有效记录保留与失败不扩权；本轮不运行cleanup-auth CLI、不授予实际运维清理。所有真实引擎配置入口清空，MySQL/PostgreSQL分别NOT_RUN；已有两个独立测试进程SQLite专项重新执行，不冒充真实双副本。仍沿原PR7分支逐文件提交/指定代理推送/远端读回，更新原Draft PR，不新建重复PR、不合并/发布/部署/RC/LIVE。

## OPS_CORE_COMPLETE_DELIVERY_V1 / M1

从PR7正式合并c7b66613a6e4f736c87604bcbadbf480c7bff0c7的实际main建立feature/ops-core-elk-logging-v1。只开发日志、本地临时目录/合成测试和必要文档；原业务逻辑/身份/三管理GET/模型/迁移不改。每批重新执行Skill完整性和适用测试，本批162项159PASS/3主机symlink SKIP；Go仍使用现有1.27.3、GOTOOLCHAIN=local、GOPROXY=off、GOFLAGS=-mod=readonly、CGO0，清空两个真实数据库测试入口，不执行download/tidy/升级。

本地日志：将config/logging.local.fragment.example.json中logging合入私有本地配置，core mode必须local或test。root和archive_dir相对CWD解析，程序按root/env/project/app写活动文件；档案与活动目录分开。同一目录只允许一个Logger/进程，正常关闭或进程退出后可重新获取OS锁，不通过删除锁文件夺锁。四个活动文件名固定debug.log/info.log/warn.log/error.log；按级别独立路由；prod即使debug=true也不写DEBUG。时区显式配置，已内嵌Go时区数据，无隐含主机时区依赖。MaxBytes含整行UTF-8及换行，活动文件严格小于配置上限，上限必须小于1GB。

正式配置不得使用local_only；root固定/service/logs/app。用户已授权项目自行制定日志策略，项目名ops-platform、应用ops-core、Asia/Shanghai、100MiB阈值、event/request_id及归档规则见[日志策略](LOGGING_POLICY_V1.md)和config/logging.fragment.example.json。ENV仍显式选择，operations_confirmation_ref仅可选追溯，不是额外运维审批门禁。真实持久挂载/采集状态仍见[确认表](LOGGING_OPERATIONS_CONFIRMATION.md)。Core运行模式production与日志环境prod不同。生产serve缺日志配置拒绝启动；其他本地旧配置可无文件日志。正式两节点相同可见路径须由独立物理挂载隔离，不擅自增加node子目录，也不将容器临时盘当永久存储。

轮替在下一次写入前触发：日期变化或写后将达到大小上限时，将已Sync/Close的旧活动文件以级别/日期/随机ID命名，非覆盖原子重命名到明确归档目录并重开。Windows使用MoveFileEx(flags=0)，Linux使用Renameat2(RENAME_NOREPLACE)，不启用跨卷复制降级，只支持对应原子操作的同文件系统。不覆盖既有归档，不自动删归档，跨盘/权限/磁盘/Sync/轮替失败安全报错并停止写入；不降级临时目录或自动修复损坏日志。磁盘短写可能保留不完整尾行，启动拒绝尾部缺换行或已有达到大小上限的活动文件，保留现场由获准运维处理，不承诺故障下凭空补齐JSON。归档采集范围/去重/旧句柄尾部读取与新文件发现必须由真实ELK验收，不能用单元测试替代。

默认JSON仅timestamp/level/project_name。include_event/include_request_id只在明确允许时输出受控事件及有效32位hex服务端ID；不提供任意attrs/message入口，不写采集器fields.*、app、unique_appname。采集端按公司project_name + app规则映射，实际结果NOT_RUN。启动前日志初始化失败返回固定错误；运行中失败固定stderr报告并触发最多10秒HTTP优雅停止后关闭连接；底层OS文件I/O阻塞需平台处置，不能由HTTP期限保证文件系统恢复；保留已经返回的业务结果，不自动重放。正常退出关闭日志/锁/数据库连接；Close失败以非零退出码报告。

适用命令：go test -count=1 -timeout=120s -json ./...；go vet ./...；go mod verify；固定commit的git archive干净构建Windows/amd64服务并校对version/hash。日志双进程测试仅临时目录；公司两副本/共享数据库/ELK/NAS/UAC均NOT_RUN。本批OpenAPI与冻结Envelope只比较原字节，不生成/覆盖。M1的DraftPR后停止独立审核；不合并、不部署、不创建RC，不推进M2真实通信或数据库资源准备。

## M1 request_id 修复验证

OPS_CORE_REQUEST_ID_FIX_V1 在原 feature/ops-core-elk-logging-v1 / Draft PR8 修复。定向命令 `go test -count=1 -run TestCoreHealthAndRefusalAreLoggedWithoutChangingEnvelope -v ./cmd/core`；先复现原错误Envelope与Header不一致，再断言200/401/403/503的日志、Header、错误ID相等及合法32位hex客户端伪造ID不被采纳、不同请求ID不重复。按上文既存离线工具链和SQLite隔离设置运行全量回归/vet/mod verify及固定提交干净构建。完整日志与产物在任务外部证据目录，不提交二进制/合成数据库。没有真实ELK、数据库、UAC或生产操作，不创建RC或进入M2。

## M3 MYSQL 离线核对

构建cmd/mysql-readiness后使用-config <批准的非秘密配置路径>，仅本地配置解析。没有execute参数，不读取真实测试环境变量，也不调用真实测试脚本。配置有效仅VALIDATED_OFFLINE，真实连接/迁移/集成始终NOT_RUN。目标负例与监听哨兵单测见cmd/mysql-readiness/main_test.go；公司测试暂缓。细节、真实矩阵缺口和恢复规则见[MYSQL_INTEGRATION_REPORT](MYSQL_INTEGRATION_REPORT.md)。

## M1 第二轮整改：正式路径与 main 同步

OPS_CORE_ELK_LOGGING_M1_ROUND2：原分支从76bf0981同步main c617437a，使用保留历史merge；README保留main的PR7状态段及M1/M3入口，CHANGELOG/DEVELOPMENT完整接续双方新增章节。PR11的mysql-readiness源码/测试/报告保持原字节，没有连接真实MySQL。

正式Root与ArchiveDir必须使用规范Linux路径，后者精确 `/service/logs/archive/{ENV}/{PROJECT_NAME}/{APP_NAME}`，无尾斜杠、点路径、重复分隔符、大小写或Windows别名；不要依赖Clean自动修正。Windows纯配置校验不创建公司目录，实际本机文件操作使用LocalOnly自定义临时目录。现有正式sit与本地JSON片段通过纯校验，无需更改。

使用既有Go1.27.3/离线缓存/CGO0，清空两个真实数据库测试入口，定向日志与request_id、全量go test -count=1 -timeout=120s -json ./...、vet、mod verify；提交后git archive干净源码重跑并构建Windows/amd64及Linux/amd64服务。Linux交叉编译不代表实跑。核对OpenAPI/冻结Envelope与原Core文件原字节；证据不复用历史234计数。不合并、不创建RC、不部署、不进入M2，原PR8保持Draft。

## 品牌管理 V1 本地验证

本任务独立worktree/分支，基于c7b6661，从未合入ELK/UAC等并行功能。现有Go1.27.3绝对路径D:/AI_DEV/artifacts/ops-core/toolchains/go1.27.3/go/bin；缓存GOMODCACHE=D:/AI_DEV/artifacts/ops-core/go-cache/pkg/mod，GOCACHE=D:/AI_DEV/artifacts/ops-core/go-cache。进程设置GOTOOLCHAIN=local、GOPROXY=off、GOSUMDB=off、GOFLAGS=-mod=readonly、CGO_ENABLED=0；清空OPS_CORE_TEST_MYSQL_CONFIG及OPS_CORE_TEST_POSTGRESQL_CONFIG，不下载/升级。

定向go test -count=1 -timeout=120s -run 'TestBrand|TestManagement' ./internal/core；全量go test -count=1 -timeout=120s -json ./...、go vet ./...、go mod verify。候选Schema测试在Go中复用现有jsonschema/v6，读取两候选文件；data原忽略规则不放开，只将两个指定候选文件显式暂存。OpenAPI先生成至任务artifact目录，确认仅品牌路径变化后更新docs/openapi.json，冻结Envelope逐字节保持。

新品牌默认停用；管理者通过原PATCH附expected_revision/reason启用及单独授权，不用候选数据自动开通。本地使用既有testApp隔离SQLite，进程/临时目录由测试清理；不启动公司服务或连接真实UAC/数据库/NAS。固定commit通过git archive干净导出后复验/构建，服务不常驻。仅Draft PR等待独立审核，不创建RC/部署/LIVE。

## PR9 R1/R2/R3 整改验证

沿原独立品牌worktree，从f43896e起，复现失败日志与修复后日志保存在独立artifact目录brand-management-v1-pr9-r1-r3。定向执行TestRequestID、TestBrandCandidates/TestBrandHistoricalNameSearch、品牌Schema负例，再全量go test/vet/mod verify。全部真实引擎测试配置清空，仅已有Go1.27.3/锁定离线缓存；不安装新依赖。最终commit用git archive干净导出，重复测试及Windows amd64、Linux amd64两次CGO0构建；Linux产物仅交叉编译，未在Linux执行。OpenAPI生成至artifact，必须与已提交文件逐字节一致；冻结Envelope及本轮未授权旧核心模块与输入f43896e逐字节校对。保持原Draft PR9，结束不启动常驻服务、不创建RC。

## OPS_CORE_PR8_ADAPT_PR9_V1

在原PR8分支以保留历史merge同步main cb493863fee9ae121e2da798064ad2b90a688800。以PR9源码为准恢复request_id.go/App.ServeHTTP/响应错误辅助函数与原调用签名，删除PR8重复Context key/withRequestID/requestID及相邻额外request参数。日志包装器只读取服务端响应Header，不接收客户端ID，不新增生产测试入口。

cmd/core/pr9_logging_integration_test.go使用实际App.ServeHTTP与serviceLogs.handler：覆盖200/401/403/503、品牌创建与资料/别名修改两条审计、Result.Headers覆盖拒绝、四并发品牌请求、真实合成HAContract不匹配的路由前拒绝、日志关闭后的已提交品牌响应及审计保留。SQLite/MemoryVault/临时日志目录均合成隔离；HA测试不修改生产HA实现。按既有Go1.27.3、离线缓存、CGO0、清空真实引擎测试入口执行全量/vet/modverify和固定archive的Win/Linux构建。最终SHA、命令/退出码/数量及哈希在本轮外部证据绑定；不沿用旧PASS，不创建RC或部署。

## M2 UAC 通信准备

`go build ./cmd/uac-preflight` 构建离线配置检查工具；`--config <非秘密配置>` 仅校验配置，不进行DNS、拨号、代理或HTTPS。有效配置即使同时提供 `--execute` 和任意 approval_ref，也返回 UAC_NETWORK_EXECUTION_DISABLED，网络/登录阶段仍NOT_RUN。当前没有真实执行入口；未来须先实现可信端点准入并另行批准。示例字段留空；不修改系统代理/CA或降低TLS策略。使用和验收见[UAC_CONNECTIVITY_REPORT](UAC_CONNECTIVITY_REPORT.md)。无需数据库或Client Secret，本批不启动Core服务。

## PR #10 P1 历史修复与当前安全边界

历史P1修复提交 `a24bdf827acc463d39a295602af5202288df5eed` 已将当时main `c617437a9ac46999c22808a5e3e851274a6113a1` 合入PR10分支并保留MySQL离线工具；该SHA不是当前main。本轮同步基线为 `e1584230675b8deddb37cadd936214cd09033a75`。当前统一规则如下：当前公开Check与CLI仅离线，真实网络执行完全关闭；有效配置提交 `--execute` 时，不论 approval_ref 是否为空，均在任何DNS、拨号、代理或HTTPS调用之前拒绝并报告 UAC_NETWORK_EXECUTION_DISABLED；未请求execute时仅返回离线配置状态，所有网络/登录阶段NOT_RUN。loopback也没有公开豁免。原网络runner仅保留在_test.go供既有合成TLS测试，生产包无网络构造或执行路径；原OIDC登录系统不变。

以后若开放真实通信，必须另行实现可信端点准入机制并取得真实执行授权，将批准记录、精确地址、DNS解析目标与执行权限绑定；非空字符串、域名格式合法或loopback均不是批准。不绕过公司TLS/代理/CA。当前缺可信目标清单，真实UAC始终NOT_RUN；外网/内网/link-local/localhost/解析变化目标均不触网。本轮失败复现使用注入的本地失败transport，未连接真实目标；最终固定SHA回归与产物见外部报告。不合并、RC、部署或LIVE。

## M4 POSTGRESQL 离线核对

构建cmd/postgres-readiness后使用-config <批准的非秘密配置路径>，仅本地配置解析。没有execute参数，不读取真实测试环境变量，也不调用真实测试脚本。配置有效仅VALIDATED_OFFLINE，真实连接/迁移/集成始终NOT_RUN。目标负例与监听哨兵单测见cmd/postgres-readiness/main_test.go；公司测试暂缓。细节、真实矩阵缺口和恢复规则见[POSTGRESQL_INTEGRATION_REPORT](POSTGRESQL_INTEGRATION_REPORT.md)。

## 2026-11-10 · PR #12 合并前整改

OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1：原分支保留历史合入最新main `c617437a9ac46999c22808a5e3e851274a6113a1`，按段保留双方共享文档及已合并MySQL说明。MySQL和PostgreSQL两个离线工具并存，真实PostgreSQL不连接，生产数据库适配不改。串行本地全量Go预检通过；最终固定源码测试、vet、mod verify、Windows构建与远端SHA在本轮外部交付记录绑定，旧结果不冒充新SHA验证。真实外部集成NOT_RUN；普通推送更新原Draft PR，等待独立复审，不合并/RC/部署/LIVE。

## 2026-11-10 · PR #12 第二轮基线同步

PR12_SECOND_REVIEW_ALIGNMENT_V1：原 HEAD `d305845daebeb84be08e250323ac3b79f49219a6` 以保留历史的 merge 同步本轮 main `0d04bd28de8fad1a2c946b0adb46751489c7f3e9`。上述 c617 等 SHA 为历史批次基线。逐段保留双方文档，包括 MySQL 离线核对、M1 日志、品牌管理、服务端 request_id 及 M2 UAC 网络关闭说明。PostgreSQL 离线工具及测试保持原字节；本轮不重新开发 M4，不修改生产数据库适配器、权限、Session、Cursor、幂等、API 或冻结 Envelope。

本轮最终提交从干净 Git archive 重新执行全量 Go 测试、vet、mod verify、Windows/amd64 服务及 MySQL/PostgreSQL/OpenAPI 工具构建、OpenAPI 与冻结 Envelope 字节核验；具体结果、命令、退出码、跳过原因、产物 SHA256 和远端回读绑定于本轮外部固定 SHA 交付记录，不使用历史通过数量替代。真实数据库连接/迁移、UAC、NAS 等仍 NOT_RUN；保持原 Draft PR，等待独立审核，不创建 RC、不合并、不部署或 LIVE。

## PR #13 本轮同步与验证

OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1：原分支保留历史并合入当时最新 main `c617437a9ac46999c22808a5e3e851274a6113a1`，README 按段保留 MySQL 与 M5 内容，其他文档自动合并后核对。重新执行 `go test -count=1 ./...`、`go vet ./...`、`go mod verify` 及固定 SHA Windows/amd64 构建。全量测试包含两个独立 SQLite Core 进程、loopback 分流/故障/重启、未知写不重放及进程回收；不执行真实数据库/公司 LB 测试。最终命令、输出、构建哈希与远端 SHA 由本轮外部记录保存，不沿用旧分支的 PASS 代替。

## PR #13 第二轮固定源码验证

OPS_CORE_PR13_M5_SECOND_REVIEW_V1：原分支保留历史同步 main `1301e230207cfa8937e6c2d9bc3a00f1b702aad8`，旧基线记录仅为历史。M5 测试按当前 BRAND_CREATED 契约核对创建审计，精确一条，不调整生产逻辑。先保全旧断言失败与修复后日志，再在最终提交的干净 archive 运行 `go test -count=1 -timeout=120s -v -run '^(TestTwoReplicaLoopbackLoadBalancerFailover|TestSyntheticBalancerNeverRetriesForwardedWrites|TestHATwoIndependentProcesses)$' ./internal/core`；另执行全量 `go test -count=1 -timeout=120s -json ./...`、`go vet ./...`、`go mod verify`、Windows/amd64 构建及临时 OpenAPI/冻结 Envelope 字节比较。

仅既有 Go1.27.3、锁定离线依赖、CGO0，GOTOOLCHAIN=local/GOPROXY=off，并清空真实引擎测试入口；串行验证，测试只使用临时 SQLite WAL、loopback、合成身份和本任务子进程。Session/Cursor/幂等及权限由 M5/原 HA/现有安全回归共同核对；各项实际结果及跳过原因绑定最终 SHA 的外部交付记录。结束核对测试子进程退出，无常驻服务。真实数据库/公司 LB 及物理双机仍 NOT_RUN，Linux 本轮未要求，不宣称 CI PASS；保持原 Draft PR，不创建 RC 或部署。

## 2026-11-10 · 共享文件组件验证（M6）

仅新增共享临时目录/SQLite双App组件回归，复用原文件接口；真实NAS按用户指令暂缓，生产本地适配器仍拒绝。详见[共享文件报告](SHARED_FILE_STORAGE_REPORT.md)。实际测试/固定SHA由外部批次记录绑定，不以文档草案或合成测试冒充真实集成。独立DraftPR，等待ChatGPT审核，不合并/部署/RC/LIVE。

## 2026-11-10 · PR #14 合并前整改

OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1：原分支保留历史合入最新main `c617437a9ac46999c22808a5e3e851274a6113a1`，按段保留双方共享文档及已合并MySQL说明。共享本地文件合成测试、权限/撤权/幂等、孤立证据保留及生产local拒绝保持，不新增NAS provider。串行本地全量Go预检通过；最终固定源码测试、vet、mod verify、Windows构建与远端SHA在本轮外部交付记录绑定，旧结果不冒充新SHA验证。真实外部集成NOT_RUN；普通推送更新原Draft PR，等待独立复审，不合并/RC/部署/LIVE。

## 2026-11-10 · PR #14 第二轮基线同步

OPS_CORE_PR14_M6_SECOND_REVIEW_V1：原 HEAD `42acec109252fb367896e06c85ebd2453e4ca518` 以保留历史的双父 merge 同步本轮 main `f638454d6060372a6db0f2976971262b53739815`。上文 c617/c7 为历史批次基线，不是当前 main。双方有效文档、M6 测试及历史证据保留；主干已合并的品牌、权限、request_id、日志、UAC、MySQL/PostgreSQL 离线工具和修复后的 M5 测试均保留。M6 仍是同进程两个 App/独立连接池/共享临时目录与 SQLite 组件测试，不能因为主干包含 M5 就声称 M6 文件链路已通过两个 OS 进程或真实 NAS 验证。

本轮仅同步及修订四份文档，shared_file_storage_test.go 原字节不变；不改生产 files.go、文件 API、权限、数据库适配器、模型/迁移或依赖，不新增 NAS provider、自动 GC 或删除未索引文件/历史证据。最终提交从干净 archive 新执行 `go test -count=1 -timeout=120s -run TestSharedFile -v ./internal/core`、全量 Go 回归、vet、mod verify、Windows/amd64 构建、临时 OpenAPI 与冻结 Envelope 字节核验；实际结果、跳过原因、源码/产物 SHA256 和远端回读绑定本轮外部交付记录，不复用旧212通过数量。真实 NAS/数据库/UAC等仍 NOT_RUN；保持原 Draft PR，等待独立复审，不合并、不创建 RC、不部署或 LIVE。

## 2026-11-10 · 委托管理读取权限设计（M7）

仅交付委托管理读取CONTRACT_DRAFT和当前拒绝路径回归；不新增动作、接口、模型或扩大权限。详见[权限设计](DELEGATED_ADMIN_READ_DESIGN.md)。实际测试/固定SHA由外部批次记录绑定，不以文档草案或合成测试冒充真实集成。独立DraftPR，等待ChatGPT审核，不合并/部署/RC/LIVE。

## 2026-11-10 · PR #15 合并前整改

OPS_CORE_PR10_12_13_14_15_16_MERGE_REMEDIATION_V1：原分支保留历史合入最新main `c617437a9ac46999c22808a5e3e851274a6113a1`，按段保留双方共享文档及已合并MySQL说明。权限提案保持CONTRACT_DRAFT及当前拒绝回归，三个管理GET权限和动作注册不变，新委托范围未实现。串行本地全量Go预检通过；最终固定源码测试、vet、mod verify、Windows构建与远端SHA在本轮外部交付记录绑定，旧结果不冒充新SHA验证。真实外部集成NOT_RUN；普通推送更新原Draft PR，等待独立复审，不合并/RC/部署/LIVE。

## 2026-11-10 · PR #15 第二轮基线同步

OPS_CORE_PR15_M7_SECOND_REVIEW_V1：原 HEAD `cd16db9333e256bef0fd7f6b1b06aca36b8fdf20` 以保留历史的双父 merge 同步本轮 main `f72e16a098cbe7bc1266b47f553f60e716c36ec3`。上述 c617/c7 为历史批次基线，不是当前 main；双方文档、原拒绝测试及历史证据保留。主干已合并的品牌、request_id/日志、UAC、MySQL/PostgreSQL 离线工具、M5/M6 测试均保留。本轮只主动修订四份文档，拒绝路径测试与旧 HEAD 原字节一致，当前 main 的所有生产代码、动作注册、路由、API、模型/迁移、依赖和权限判断原字节保留。

新委托管理读取继续 CONTRACT_DRAFT、IMPLEMENTATION=NOT_IMPLEMENTED、PERMISSION_OWNER_APPROVAL=PENDING；既有 IMPLEMENTATION_STATUS=NOT_IMPLEMENTED_NEW_SCOPE 同义限定于新增委托范围。不同于现有已实现的超管管理读取，本提案没有获准或实现委托新能力；写动作不能推导读取权限，不新增路由、权限动作、模型、迁移或生产代码，不扩大管理员范围。最终固定 SHA 从干净 archive 新执行拒绝路径定向、全量 Go 回归、vet、mod verify、Windows 构建和临时 OpenAPI/冻结 Envelope 字节核验，实际结果及远端回读由本轮外部记录绑定，不复用旧217通过数量。保持原 Draft PR，等待第二轮独立审核；不合并、不创建 RC、不部署或 LIVE，真实外部集成 NOT_RUN。

## 2026-11-10 · PR #16 输出安全整改

本轮合入main `c617437a9ac46999c22808a5e3e851274a6113a1`，保留MySQL离线工具与本分支证据SHA256/祖先校验。P2复现：旧输出入口会覆盖合成临时哨兵文件；现要求显式 `--report-dir`，目录必须已存在并与仓库、证据根及manifest目录分离，不允许交叠、路径穿越、符号链接或Windows junction（含祖先）。`--output`仅接受该目录下单个全新 `.json` 文件，可传文件名或目录内绝对路径。默认不覆盖，不提供覆盖开关。先写同目录自有临时文件并flush/fsync，再以硬链接原子、不替换地发布；文件系统不支持时安全失败，不降级覆盖。仅清理自己临时文件，不删除既有证据。使用者须保证报告父目录稳定并受信任，不承诺抵御可并发替换本机目录的攻击者。

调用：`python -B -X utf8 scripts/check_delivery_evidence.py --manifest <manifest.json> --evidence-root <证据根> --repo <源码根> --expected-source <SHA> --report-dir <已存在的专用报告目录> --output <新报告.json>`。旧调用必须补报告目录。写入正常BLOCKED报告仍退出3；已有目标、非法输出或写入失败退出2，不能将工具执行成功当综合验收PASS。新增输出/覆盖/目录边界/链接元数据/写故障/目标竞争测试后本地14项Python测试通过；真实Windows junction未实测。固定SHA Go/vet/verify/Windows与生成器字节对照以本轮外部记录为准。综合验收仍BLOCKED，真实外部集成NOT_RUN，不合并、创建RC或部署。

## 2026-11-10 · PR #16 第二轮主干与验收状态对齐

OPS_CORE_PR16_M8_SECOND_REVIEW_V1：原 HEAD `fbce30da064e8796e697ebc50246afc1ecbe7076` 保留历史合入本轮 main `b182037186d702e1d18daaa96475f190dd16b096`。PR #8–#15 已正式合并；旧 c7/c617、初始未整合描述及旧测试数量仅作历史。PR #16 自身仍是 Draft、未合并。M7 仅提案和拒绝回归进入 main，CONTRACT_DRAFT、IMPLEMENTATION=NOT_IMPLEMENTED、PERMISSION_OWNER_APPROVAL=PENDING，不代表新权限批准。

本轮只修订五份状态/共享文档，证据检查器及14项Python测试（含P2输出安全修复）原字节不改，生产Core/依赖/API/权限/模型/迁移及冻结Envelope原字节保留。最终固定SHA从干净archive新跑Python14项、Go全量/vet/mod verify、Windows构建、临时OpenAPI/冻结字节核验，并用真实已合并M1–M7来源/历史本地回执和本地Git祖先执行检查器，外部UAC、MySQL、PostgreSQL、NAS、ELK、Portal HTTPS、真实双节点仍NOT_RUN；DELEGATED_PERMISSION_APPROVAL为BLOCKED，综合验收仍BLOCKED。实际命令/结果/哈希及远端回读由本轮外部记录绑定，旧报告不冒充新SHA测试。保持原Draft，等待第二轮独立审核，不合并、RC、部署或LIVE。

## 配置默认值与运行诊断

省略或填 0 时，配置加载显式采用原默认值：Session TTL 3600 秒，文件上限 10 MiB，租约 60 秒，心跳 90 秒。负数仍会被拒绝。直接调用 Config.Validate 只检查配置，构造 App 时应用相同默认值。

非 HA 进程的 Cursor 签名密钥随启动生成。重启后持有旧 Cursor 的调用方应从第一页重新查询。启用 HA 时，使用已配置的共享签名密钥与消费记录。

日志字段提案为整数 `duration_ms`（从 HTTP 中间件接入到响应处理完成，以单调时间测量）和低基数 `failure_stage`（候选值 `authentication`、`authorization`、`database`、`credential_cleanup`）。字段名、消费者解析及采集兼容性待确认，当前日志 JSON 沿用既有字段。OIDC 临时凭据尽力清理失败使用现有 operation_failed 事件及服务端 request_id，不包含凭据引用或底层错误。对于 HA 数据库凭据库，清理在浏览器取消后仍有独立五秒时限。

## 本机遗留开发产物

规范源码以固定 Git SHA 的跟踪文件为准。本机工作区另有被忽略的 `src/`、`tests/`、`.venv/`、`dist/` 和 `work/`。前四项可能包含旧 Python 源码、用例、解释器环境或构建包，work/ 包含一次性本地脚本。Go 验证从独立工作树或 Git 导出执行。

隔离清单应记录每项的归属、现有脚本和作业引用、最后使用者及保留要求。经使用者确认后，将仍需保留的材料归档到工作树之外的项目历史目录。当前只完成清单和跟踪状态核对，保留原工作区内容。

## 盘点本地未索引文件

运行 `ops-core -command inspect-local-files -config <local-config.json>`，使用 `test` 模式、已存在的存储目录及相应隔离数据库。使用受信任且盘点期间稳定的目录，建议在两节点停止上传后盘点。命令在读取凭据和连接数据库前校验目标。维护命令及盘点共用单一信号 Context，连接建立后的操作继承该 Context。

- SQLite 只接受指向已有本机普通数据库文件的 `file:...?mode=ro` URI，查询参数须仅含 `mode=ro`。
- MySQL/PostgreSQL 只接受数值回环 TCP 地址 `127.0.0.1` 或 `::1`、专用 `ops_core_test_<名称>` 库和 OS 凭据引用。须事先批准具体测试实例。MySQL 可选 `tls=true`、`charset=utf8mb4`。PostgreSQL 要求明确端口、`sslmode=require` 或已验证证书的模式，可选 `connect_timeout`（1–30 秒）和 `application_name`，拒绝服务覆盖。

命令分批核对符合存储键格式的普通文件及 FileRecord 索引，只把未找到索引的键写到 stdout。它不会读取文件内容、创建目录或修改文件与数据库。

`REVIEW_REQUIRED` 表示还需核对进行中的上传、幂等回读、UNKNOWN 结果和外部证据引用。目录与数据库没有共享快照，任何候选项均需再次核对。保留已有索引的历史版本及所有证据，输出仅供获准操作者查看。命令没有回收功能。

审计列表继续验证整个匹配结果集的 Cursor 签名和偏移。SQL 限量分页需要先决定是否引入新版本 Cursor，或设计能保留整集变更失效行为的版本索引。

GET 事务盘点：

| 入口 | 一致性依赖 |
|---|---|
| 三个管理读取 | 独立权限检查。开通状态及板块成员分页沿用 Cursor 消费专用事务。 |
| 文件内容及数仓写入回读 | 文件下载写审计。数仓可保存回读状态及审计，两者保持写事务。 |
| 审计列表、使用统计、员工、品牌、角色、授权、执行状态 | 复用请求内员工和管理范围检查。后续按查询形态评估简化，并验证 SQLite 快照和 MySQL/PostgreSQL 隔离语义。 |


## OPS_CORE_RELIABILITY_REMEDIATION_V1 · 当前可靠性整改基线

基线源码为 PR #27 合并后的 main **66433110c63e7fe0f1ca6ed733c6db77b436ce2e**。本任务先只登记状态和修改边界，不在基线 PR 中改运行代码。

- 17 项逐项状态、最新源码位置、准确修正、预计修改文件见 [OPS_CORE_RELIABILITY_REMEDIATION_V1](OPS_CORE_RELIABILITY_REMEDIATION_V1.md)。
- 当前统计：P1 OPEN=3；P2 OPEN/PARTIALLY_FIXED/DECISION_REQUIRED=11；P3 OPEN=2；FIXED=1（#8，PR #26）。
- 按 A 上传生命周期 → B 自动化状态机/锁 → C Bootstrap/权限 → D 数据库/HA → E 分页 → F 日志/幂等保留/JWKS 顺序串行推进，避免共享文件并行写入。
- #3 日志故障策略必须先由 Product Owner 决策；#12 不得以 Employee.Superadmin 唯一 true 约束代替 Bootstrap 单次初始化门禁；#2 不得将 CLEANUP_PENDING 直接当作可释放账号锁的 terminal 状态。
- 当前 HTTP Context 已通过 GORM DB.WithContext 传递；后续仅处理数据库锁等待超时与错误映射，不重复重写 Context 主链路。
- Skill 1.6.3 的本机安装包身份须由实际开发机在每批代码开发前核验；本会话无法验证本机包，故不宣称 SKILL_COMPLIANCE=PASS。
- MySQL/PostgreSQL/UAC/NAS/ELK、Release Candidate、Production、LIVE 均保持 NOT_RUN/NOT_CREATED。

## 本地上传限额与恢复

上传正文读取期限为 20 秒。每个逻辑数据库最多保留 12 个暂存槽位，单槽暂存上限为配置的 max_file_bytes 加一字节超限探针。同卷封存和正式文件共享内容，不额外复制文件。上传及恢复目录需位于受信任、支持同卷 rename 和 hard link 的本地存储；serve 在开始监听前会探测这两项能力，不支持时直接失败。发布和恢复只持短数据库事务。正式 NAS 适配边界沿用原规则。

上传的 multipart 元数据（brand_id、module_id、application_id）必须位于 file 部分之前；字段齐全后立即执行授权预检，未通过时不读取文件体。通过预检后依次申请进程级并发槽位、创建该请求的暂存目录、申请数据库槽位，再读取文件内容；任一路径退出时都会释放已持有的内存槽位。提交事务仍会重新校验，因为权限可能在接收期间变化。读体超时映射为 408 UPLOAD_TIMEOUT，谱系唯一约束冲突映射为 409 REVISION_CONFLICT。

本地维护命令 `ops-core -command recover-local-uploads -config <test-config.json>` 核对同一数据库与存储根目录下的过期意图，回报 recovered 数量。SQLite 使用已有数据库的 `file:...?mode=rw`。MySQL/PostgreSQL 沿用隔离测试目标限制及 OS 凭据引用。运行前确认数据库和 storage_root 对应，发生已知错误可再次运行命令。意图过期为 2 分钟，恢复也等待暂存目录最后变更达到该时长。恢复成功会释放槽位并保留已提交文件。暂存目录消失但存在 FileRecord 时，先核对正式文件为普通文件、实际大小与记录一致且记录中的 SHA256 非空并匹配内容，不一致保留意图并返回完整性故障。暂存目录消失且没有 FileRecord 时，只要正式存储键仍存在就视为无法归属：不删除文件、不释放槽位，返回 FILE_INTEGRITY_ERROR 等待人工核对；只有正式键也不存在才释放槽位。清理已发布键前必须有封存副本且 SameFile 成立，否则同样保留。单次恢复最多扫描 256 个暂存目录，未扫描完的部分在下次运行继续；每条失败信息都带存储键或目录名前缀，便于定位。遇到不一致时保留原证据与槽位，按现有只读盘点和运维恢复流程核对。发生 UNKNOWN 时客户端使用原键读回或重放，不换键重复写入。

维护失败（启动回收、周期回收、上传内回收与清理）不再静默丢弃，通过 `OnMaintenanceFailure` 触发结构化 `dependency_failed` 事件。记录只携带封闭的脱敏字段 `operation`、`storage_key`、`error_code`、`failure_count`、`recovered_count`；`storage_key` 必须是 32 位小写十六进制，`error_code` 只取 API 错误码或兜底 `MAINTENANCE_FAILURE`，底层驱动文本、路径与 SQL 不进入日志，校验不通过的明细整体丢弃。槽位占用仍以数据库中的未过期意图和存储目录为准。

故障注入验证面向进程退出及数据库提交回执丢失。断电时的目录持久性和真实共享卷行为仍待目标环境验证。

## 首次管理员初始化

隔离新库先运行显式迁移至当前 Schema，再按既有员工身份核实流程使用 `bootstrap-admin`。初始化成功后，同一数据库的再次调用被拒绝。升级前已有员工的库沿用现有管理员管理流程。无管理员的历史库须先核对运维恢复方案。

## UAC 域账号首次绑定

完成 `0007_uac_domain_accounts` 后，在使用 UAC 的配置中启用下列选项。功能默认关闭。每个版本在 OS 凭据库中单独存放 32 字节随机密钥的标准 Base64 文本。配置仅填引用。下列账号和员工 ID 均为合成占位值。

```json
{
  "uac_domain_account_mapping": true,
  "uac_domain_account_active_key": "v1",
  "uac_domain_account_key_refs": {"v1": "uac-domain-key-v1"},
  "uac_domain_account_operators": {"windows-sid:S-1-5-21-1-2-3-1100": "verified-operator"}
}
```

在受控运维主机由本人使用公司核验的独立 OS 账号运行 `ops-core -command uac-operator-identity`。Windows 从进程令牌取得用户 SID，Linux 使用主机标识派生值与进程有效 UID。由有权维护部署配置的人员确认该 OS 账号归属后，将返回值与现有 Core 员工 ID 一起录入受控配置。登记命令须使用已续登记 HA 契约的配置，员工白名单随 HA 配置摘要核验。共享、自动化和临时账号不得纳入名单。Linux 不应复用已登记 UID，也不得复制主机标识。命令每次读取实际进程身份并确认对应员工仍为 ACTIVE。登记记录与审计同事务提交，审计保存操作者员工 ID、实际 OS 身份和目标员工 ID。

轮换前把新版本放入所有节点和运维命令使用的凭据库，保留仍有登记引用的旧版本。停止旧副本和登记任务，使用相同的引用和密钥切换活跃版本，按原流程续登记 HA 契约，再启动副本。新登记使用活跃版本，已有登记继续按原版本匹配。存在旧登记时删除旧版本或替换同名版本的密钥会被拒绝。保留旧版本也适用于备份恢复。若在早期未合并 Draft 已运行了不同结构的 0007，使用干净隔离库复验或由运维先审核恢复方案。

```powershell
ops-core -command register-uac-domain-account -config <config.json> -employee-id <core-employee-id> -domain-account <verified-domain-account>
```

域账号大小写和字符须与 UAC 返回值一致。登记命令返回唯一登记版本 `registration_id`，同一登记重试返回原版本。正常浏览器登录即可完成首次绑定。

运维核实录入错误或归属变化后，按原登记版本撤销，再按上面的命令登记已核实的新域账号。两个命令均使用已登记 HA 配置和经核验的运维身份。重新登记须通过完整的员工状态、身份绑定和跨密钥版本唯一性校验。

```powershell
ops-core -command uac-domain-account-registration -config <config.json> -employee-id <core-employee-id>
ops-core -command revoke-uac-domain-account -config <config.json> -employee-id <core-employee-id> -registration-id <registration-id> -reason INCORRECT_ACCOUNT
```

原因码可用 `INCORRECT_ACCOUNT`、`ACCOUNT_OWNERSHIP_CHANGED` 或 `REGISTRATION_WITHDRAWN`。撤销只针对指定版本且尚未绑定的登记。成功时释放账号占用，并原子写入操作者、目标员工、原登记版本、密钥版本和原因。过期版本和已绑定身份均拒绝。命令结果不确定时先读回当前版本并核对撤销审计，确认后再提交新登记。

## 操作回执 M0

[实施目标卡](OPS_CORE_OPERATION_RECEIPT_IMPLEMENTATION_M0.md)记录本轮授权、模型、迁移和验收计划。隔离新库使用既有显式迁移命令初始化至 `0006_operation_receipts`。在隔离 SQLite 上执行 `go test -count=1 -run TestOperationReceiptMigration ./internal/core` 核对旧账本、唯一约束、部分迁移拒绝与故障回滚。现有 HA 验收使用升级后的账本。Core 路由接入、真实双引擎和 Portal 在后续阶段验证。

## 操作回执隔离运行

仅在统一迁移后的隔离环境使用 `operation_receipts=true` 启用管理写入和本人回执接口。文件专项另用 `operation_receipt_uploads=true`，仅在现有获准本地存储适配范围内验证。两项默认关闭。切换前停止所有旧写入口并排空在途请求，所有副本使用相同配置。已登记过操作的环境不得关闭回执后继续旧写入。正式运行环境的审批和实际共享存储不属于本地配置。

同键重放遇到 `COMMITTED` 回执缺少请求摘要时，使用 `dependency_failed` 维护事件，`operation=receipt.replay`、`error_code=RECEIPT_DIGEST_MISSING`、`failure_count=1`。事件不含操作 ID、幂等键、摘要、员工或文件标识。HTTP 仍返回脱敏的 `503 DEPENDENCY_UNAVAILABLE`。

`go test -count=1 -run 'TestOperationReceipt|TestDatabasePortabilitySQLiteComponentSuite' ./internal/core` 执行隔离 SQLite 回归。真实双引擎使用两个批准的数值 loopback 专库，分别执行 `TestDatabasePortabilityIntegration`，包含 `OperationReceiptAcrossPools`。运行证据记录数据库版本、源码和用例结果。

## 管理中台审计读取

执行显式 0008 迁移后，可在受控配置中设置 audit_dashboard。字段 active_cursor_key 指定当前签发版本，cursor_key_refs 将每个版本映射到 OS 凭据库引用。凭据为独立的 32 字节密钥，使用标准 Base64 存放。两副本按原 HA 流程续登记，使密钥指纹及配置一致。先登记并部署同时验证新旧密钥的配置，再协调切换签发版本。旧版最后停止签发后至少保留 10 分钟加允许时钟偏差，再退役旧验证密钥。续登记后旧配置实例将停止提供请求，按维护窗口协调更新。

verified_business_actors 默认 false。启用前由运维核对 BUSINESS 审计历史全部来自可信写入路径，或确认可独立区分历史导入。未确认时返回 null。新查询默认关闭，启用后单次查询的处理预算为 5 秒。代表性规模下的容量和延迟目标留待发布验收。

## 品牌主数据初始化命令

在已完成显式迁移的 Core 配置中，将获准的 Windows SID 或 Linux 主机绑定 UID 映射到在职超级管理员。配置项为 `brand_master_operators`，值是 OS 身份到 Employee ID 的映射，由部署管理员管理。可用现有 `-command uac-operator-identity` 查询当前进程的 OS 身份标识。审计使用映射后重新校验的 Employee ID。

```text
ops-core -command initialize-brand-master -config <config.json> -dry-run
ops-core -command initialize-brand-master -config <config.json> -execute -expected-database-fingerprint <preview-database-fingerprint>
```

显式选择一个模式。SQLite 测试使用已迁移的本地文件 URI（例如 `file:brand-init.db?mode=rw`），预检按只读模式打开。预检以 JSON 返回候选摘要、数据库指纹、两组组合别名，以及 26 条记录的原值、拟写入值或冲突。执行重新进行完整预检，有任何冲突则整批停止。执行成功的报告为 COMMITTED，重复执行已符合目标的记录为 UNCHANGED。已有品牌保留原 ID、原展示名、已有别名和已填的官方名称，按已确认数据补充缺少的别名及负责人核验状态。若已有一次性执行记录后出现管理变更，报告冲突并保留当前状态。UNKNOWN 表示提交回执未知，先以 dry-run 和审计读回核实。

管理审计按品牌保存任务、员工、完整前后快照及结果。仅对实际变更写入审计。历史组合仍由两对指定品牌共用，VERIFIED 表示项目负责人确认。公司 SIT 和生产数据初始化另行审批。

## BEE 镜像构建

BEE 应用为 `rsc-1zu/ops-core`，本次只执行构建与镜像验证，不部署 SIT 或生产。构建源为与 GitHub 同步的公司 GitLab `main`，上下文为仓库根目录，脚本路径为 `Jenkinsfile`，镜像文件路径为 `Dockerfile`。同一次构建必须使用本仓三份配套文件：`Jenkinsfile`、`Dockerfile`、`.dockerignore`。

### 运维标准流水线

2026-11-17 用户后续明确授权：“根据#7的成功编译方式，补充进我们的标准jenkins，我需要构建成功，而且可以发布。”本版本在运维标准文件的打包阶段补齐主机编译和镜像验证；不再声明与原件逐字节一致。其他阶段、when、通知、凭据引用和标准镜像清理保持。`.gitattributes` 继续保留 Jenkinsfile CRLF；新增内容也使用相同换行。

main 默认从公司 GitLab checkout，打包阶段执行：

1. 显式使用 Bash，加载 `/service/software/gvm/gvm.sh`，选择 `go1.26`，失败即停止。
2. 锁定工具链与模块校验环境，核对实际 checkout SHA 等于 `GIT_COMMIT`，下载锁定模块。
3. 调用 #7 原有 `scripts/build-bee.sh`：检查 Go 1.26.x、干净源码、模块校验，编译 Linux/amd64、CGO_DISABLED、内嵌时区及源码 SHA 的 Core，生成二进制/校验和/构建信息。
4. 按标准文件清理同应用节点镜像，用根目录 Dockerfile 打包；传入完整 `CORE_SOURCE_SHA`，标签为 `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-core:<GIT_COMMIT前7位>`。
5. 在无网络、只读、cap-drop ALL 容器中读取版本，要求精确等于该完整提交。
6. 标准 `docker push` 上传；随后 `docker pull` 读取同标签，要求镜像 ID 与刚刚构建的镜像一致，输出 RepoDigests。失败时整体失败，不循环重试。

Go 编译在公司 Jenkins 节点执行，不依赖开发者电脑上的产物。`GOTOOLCHAIN=local`、`GOWORK=off`、`GOENV=off` 保持；模块代理使用此前批准的 `https://goproxy.cn`，保留 `GOSUMDB=sum.golang.org` 与 go.sum 校验。不安装或升级工具链/依赖，不关闭 TLS。

标准文件的 `sonar-login` / `sonar-secret` 全局凭据引用保留；阿里云目标仓库使用构建节点的 Docker 认证，不读取或复制密码。`main` 跳过 testing/ci 的旧 Java 测试及 Sonar 阶段；这些保留阶段不是 Go 测试，testing/ci 不在本轮 main 验收范围。本次不自动追加安全扫描。当前调用 build-bee.sh，不调用旧 publish-bee-image.sh 的 Harbor 预检。

离线流水线回归使用 Python + Bash：`python -B scripts/test_bee_host_pipeline.py -v`。Windows 可设置 `BASH_TEST_EXECUTABLE` 指向 Git Bash；测试提取实际打包 shell，只替换公司 GVM 路径，使用真实 build-bee.sh 及隔离 Go/Docker 边界，验证准备/编译/打包/版本/推送/远端读回失败不会报成功。这些测试不连接 Docker daemon 或 Harbor，不代替 BEE 实测。

### Dockerfile 编译与打包

Dockerfile 恢复 #7 已成功的单阶段打包配置，两处 USER 均为 vmuser，基础镜像仍为 `ic-harbor.baozun.com/ic/base-norm:v0.1`。容器内不执行 Go 编译。只复制主机生成的五个文件：二进制、二进制摘要、构建信息、非秘密 SIT 配置及其摘要；校验源码信息与配置 source_version 等于完整 SHA、UID 非 0、两份 SHA256 一致。

`.dockerignore` 只放行上述五个产物，其他源码、Git 元数据、测试、合成文件、配置和缓存均不进入上下文。构建脚本对干净源码和输出目录符号链接执行既有检查；不会删除仓库测试或生产内嵌资源。26个已批准品牌候选仍编译入二进制。

在干净 checkout、已启用 Go 1.26 的隔离构建环境，可重现打包步骤：

```bash
export GOTOOLCHAIN=local GOWORK=off GOENV=off
export GOPROXY=https://goproxy.cn GOSUMDB=sum.golang.org
go mod download
bash scripts/build-bee.sh
source_sha=$(git rev-parse HEAD)
docker build --build-arg "CORE_SOURCE_SHA=$source_sha" -t "ops-core:$source_sha" .
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges "ops-core:$source_sha" -command version
```

版本输出须为 `ops-core Go source=<完整SHA>`。本地替代基础镜像只能验证打包逻辑，不能当作公司镜像验收。该版本命令不启动业务服务或连接数据库。

### 阿里云镜像仓库推送与创建发布

目标仓库为 `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-core`。分别记录新源码 SHA、BEE 编号、push 成功摘要、pull 后相同镜像 ID、BEE 对同标签的镜像检查。构建节点需要对该仓库具有推送和拉取权限。推送命令失败或读回失败后先核对准确标签和日志，不盲重建、重推。

BEE “创建发布”的镜像检查通过，只说明平台找到产物。最终提交部署和实际 SIT 运行另行验收。平台权限、数据库及迁移、Secret provider、Pod 监听/探针、日志/存储卷、UAC 正式回调和 CA/网络缺口见下节；镜像构建不自动配置这些条件。

历史证据：#7（1340764，344a8cb）在 slave-node214 使用 Go1.26.8 主机编译并打包，未包含 push。#9（1341333，c1174fa）编译/打包/版本通过，但旧推送脚本返回 HARBOR_PREFLIGHT_UNAVAILABLE，未进入 push。#10（1341576，82f720d）在 slave-node215 切换主机 Go1.26.8 成功，基础镜像摘要仍为 94c729f9774b3e29187cb481756e489bddb7212e1bae6c3412e7abc84f6fbab2，Dockerfile 容器内编译因 vmuser 找不到 go 失败。新修正复用 #7 的实际职责分工，后续公司构建/推送结果不得沿用旧 PASS。

### 容器运行前提与当前缺口

镜像默认以 `-config /etc/ops-core/config.json -listen 0.0.0.0:8000 -allow-non-loopback` 启动。BEE 的 `envID=sit`、`PROJNAME=rsc-1zu`、`APPNAME=ops-core` 对应 Core JSON 日志配置中的 `env`、`project_name`、`app_name`，不会自动映射。日志根为 `/service/logs/app`，应用日志目录对齐平台 `LOG_DIR=/service/logs/app/sit/rsc-1zu/ops-core`，归档目录为 `/service/logs/archive/sit/rsc-1zu/ops-core`。公司 CA 由平台镜像维护，不覆盖公司信任链。

镜像通过 COPY 放置 vmuser 可读、0444 的非秘密配置 `/etc/ops-core/config.json`，不再要求挂载该文件。日志和归档仍须平台提供持久可写卷（建议最小权限 0750），镜像不修改卷权限；实际 UID/GID 和权限须在目标环境核验。若目录缺失或不可访问，启动条件未满足，不得把版本读回成功当作服务启动通过。

Core 默认 OSVault 依赖目标 OS 凭据服务。BEE 改用下节的显式 `bee-env` 后，数据库密码、OIDC client secret、根密钥及其他静态密钥读取平台秘密变量，无需 Linux D-Bus Secret Service。`oauth-*`、`session-*` 动态材料复用现有 `HASecret` AES-GCM 数据库密文存储，不能写回 BEE 环境变量。源码适配与本地合成验证不等于目标环境已接通；新镜像、数据库、契约登记及实际 UAC 仍须分别验收。

Core 已提供下节所述显式容器监听，存活路由为 `/health/live`，就绪路由为 `/health/ready` 和 `/customize_health`。BEE 使用 Pod IP 转发或探针时，仍须验证 Service targetPort、探针端口和平台网络策略。数据库迁移仍通过独立显式命令执行，不在镜像构建或服务启动时自动执行。

本镜像包含 `cmd/core` 服务及其现有维护子命令。`cmd/openapi` 是生成接口清单的工具；`cmd/mysql-readiness`、`cmd/postgres-readiness` 和 `cmd/uac-preflight` 是离线配置检查工具，按需独立构建，不能当作 Pod 运行探针。

### BEE 秘密配置与单实例 SIT

历史任务 `OPS_CORE_BEE_SECRET_PROVIDER_V1` 基于 main `73addb6dcdd5ef1d51ac96178b1756be9c16dc63`。只修改 Core 凭据接入、显式 SIT 拓扑与相关文档/回归；Jenkinsfile、Dockerfile、依赖、API、冻结 Envelope 和 schema 不变。该任务开发时数据库尚未分配；2026-11-18 已分配 PostgreSQL，当前配置与未完成验收见文末。

非秘密片段 [bee-sit.fragment.example.json](../config/bee-sit.fragment.example.json) 合并到已审核的 MySQL 或 PostgreSQL 配置中；它不是可直接启动的配置。一个环境选择一种数据库，DSN 不含密码；issuer/client/HTTPS 回调、数据库地址、存储、版本与指纹均由负责人提供。不要把示例中的 source_version 或数据库指纹占位值当成有效配置。

| 静态内容 | BEE 变量名 | 格式与用途 |
|---|---|---|
| 数据库密码 | `OPS_CORE_DB_PASSWORD` | BEE SIT 已配置；秘密值不进入 JSON 或镜像 |
| UAC client secret | `OPS_CORE_OIDC_CLIENT_SECRET` | 对应已注册的 Core Client；不是员工密码 |
| 飞书通知应用密钥 | `OPS_CORE_TASK_NOTIFICATION_APP_SECRET` | 仅配置 `task_notifications` 时需要；独立于 UAC client secret |
| 根签名密钥 | `OPS_CORE_SIGNING_KEY_V1` | 独立随机 32 字节的标准 Base64 |
| 数据库密文根密钥 | `OPS_CORE_ENCRYPTION_KEY_V1` | 独立随机 32 字节的标准 Base64，必须保留恢复能力 |
| 域账号摘要密钥 | `OPS_CORE_DOMAIN_HMAC_KEY_V1` | 仅启用预登记功能时需要；32 字节 Base64 |
| 审计分页密钥 | `OPS_CORE_AUDIT_CURSOR_KEY_V1` | 仅启用审计汇总时需要；32 字节 Base64 |

所有这些条目必须打开 BEE“秘钥类型”。程序只能检查注入值，无法从进程内证明平台开关已开启；须在 BEE 保存记录中核对。不得在聊天、JSON、Dockerfile、Jenkinsfile、命令行、普通环境配置或日志中放秘密值。不要使用 `env`/`printenv` 打印容器环境。容器具有读取权限意味着运维权限也必须受控，格式化脱敏不替代平台访问控制。

`secret_provider.bindings` 把现有秘密引用映射到对应角色的变量名。只允许所需引用，禁用功能须同时移除其配置和绑定。数据库、OIDC、飞书通知、签名、加密、HMAC、Cursor 不能复用引用或变量名。密钥变量支持 V1–V9999（无前导零），所有密码学密钥必须互不相同；所配历史 HMAC/Cursor 版本也必须完整注入。普通密码/Client secret 保留原值，不去空格；缺失、空白、控制字符、非法 UTF-8 或超过 64 KiB 均拒绝。秘密值不进入错误消息。

单实例 SIT 使用 `mode=production`、`ha.deployment_environment=sit`、`replicas=1`、`enable_local_adapters=false`；日志 env 为 sit。production 模式仍禁止 SQLite、合成身份、MemoryVault 和本地适配器。此配置复用 HA 加密及契约机制，不承诺可用性冗余。正式双副本使用 `deployment_environment=production` 和 replicas=2；旧配置不填 environment 时继续要求 2，旧省略字段的 JSON 摘要保持。部署环境不会从 `envID` 或 `SPRING_PROFILES_ACTIVE` 自动推断。

受控上线顺序（说明；实际操作另行批准）：

1. 新版本经 PR 审核合并后重新构建；确认 GitHub/GitLab/本机源码、BEE 镜像标签和 Harbor 摘要。凭据适配属于代码变更，需要新镜像；以后只修改秘密值无需重新编译。
2. 分配并核实 SIT 专属数据库及网络/TLS。配置只存密码引用，补齐平台秘密变量；内置 SIT 配置无需文件挂载，其他配置按既有方式提供；日志/归档目录仍需持久可写卷。确认准确来源 SHA 和数据库非秘密指纹。
3. `-command database-fingerprint -config <config>` 只解析非秘密配置，不连库或读秘密；首次使用尚未合入本 BEE 片段的数据库基础配置（不含 ha 和 secret_provider）取指纹，再合入片段并填入指纹。bee-env 要求 ha，不能只移除 ha 而保留 provider。正式执行迁移前复核目标身份。所有访问数据库的维护命令均读取同一静态 provider。
4. 在批准窗口显式执行 `migrate`，验证完整 0001–0008 账本与结构；新专属库再执行 `register-ha-contract`。已有契约不得重复注册：先停旧实例，备份和核对原根密钥，再执行 `renew-ha-contract`。启动不会自动迁移、登记、续登记或生成密钥。
5. 按现有容器监听运行；验收 ready、匿名受保护接口 401、真实 UAC 回调/刷新/退出以及容器重建后的会话恢复。核对临时材料仅以密文保存。实际业务/品牌数据初始化和员工授权各自另行批准。

每个进程启动时读取一次秘密快照；BEE 修改秘密后须重新发布容器才能生效，不会热读取。有效旧容器不会因为页面值更新立即换钥。根签名/加密密钥改变会导致 HA 指纹不一致，启动和续登记均拒绝；不得删除契约、清空密文或随机再造旧密钥来强行启动。根加密轮换需要另审的逐条重加密和恢复方案，本轮未实现。域账号 HMAC 必须保留已有记录涉及的旧版本；审计 Cursor 按现有最长 10 分钟有效期和时钟偏差保留旧验证版本，再受控退役。配置、源码及相关指纹变化均按原契约流程续登记。

回退 OSVault 时，先停止实例，把相同静态秘密安全提供到已批准的 OS 凭据服务，移除 secret_provider，再按批准流程续登记。不能让 provider 切换改变根密钥或丢失数据库密文。真正数据库故障/提交未知时先核对原登记和数据，不能盲重试迁移/登记。

本地验证使用既有 Go 1.26.2、禁网络与只读依赖缓存、临时 SQLite 和合成 TLS OIDC；清空真实 MySQL/PostgreSQL 测试配置。覆盖静态绑定、缺失拒绝、CLI 启动/维护、登录过程跨重启、独立进程密文读回、刷新/退出/清理及篡改拒绝。完整回归、vet/mod verify、OpenAPI 对照和固定源码 Windows/Linux 构建的实际结果见 [CHANGELOG](CHANGELOG.md) 与本轮验收报告。生产配置不使用这些测试值。

Go 1.26 本地验证、源码及产物哈希见对应验收记录。此前本机访问公司 Harbor 超时。BEE #3、#4 均已通过依赖校验、Go 测试、vet、OpenAPI 核对和编译，但固定公司镜像分别返回 `id: unknown user myuser`、`id: unknown user mymuser`。此前对截图用户名的判断有误，2026-11-17 按用户补充的文字说明改用 `vmuser`。当前 Dockerfile 以 vmuser 执行构建步骤，并在最终阶段核验 UID 非 0；缺失或 root 身份必须拒绝。历史定制流水线曾在打包前额外执行身份读回。BEE #6（1340713，源码 7899b23a）已在公司节点完成镜像打包和无网络版本读回，实际账号为 vmuser（UID/GID 700）。PR #45 合并后的 BEE #7（1340764，源码 344a8cb）也已完成测试、编译和镜像打包，但未推送 Harbor。构建结果不证明安全门禁通过，本轮按用户要求不追加安全扫描。证书、Secret、Pod 网络、挂载权限与 SIT 启动须独立验收，没有部署或发布授权。

### BEE 取消请求测试的 SQLite 生命周期

BEE #5（1340616，`0c6adb7`）的 `TestAuditingApplicationLookupFailureLeavesNoReceipt/request-canceled` 在取消后的读回报 `no such table: audit_events`。原测试使用单连接共享内存库；最后一个连接关闭会删除该库，见 [SQLite 官方说明](https://www.sqlite.org/inmemorydb.html)。取消事务时连接可能被丢弃，导致恢复断言访问新建的空库。本次只在该子场景打开同一测试 DSN 的独立保活连接池，并随测试清理；不改变应用连接池、取消行为或业务断言，不重新迁移或重建数据。

Linux Go 1.26.2 隔离复现原测试 100 次中 2 次相同失败；修正后该场景 500 次 PASS，全量 284 PASS / 3 SKIP，vet、OpenAPI 字节比较 PASS。生产 Go 源码、Dockerfile、Jenkinsfile 及依赖不变；PR #44 获准合并后，BEE #6 在 7899b23a 实际完成 284 PASS / 3 SKIP、编译和公司镜像打包；#5 的失败保留为历史证据。


### 容器监听配置

任务 OPS_CORE_CONTAINER_LISTENER_V1（2026-11-18）将监听绑定与外部域名分开配置。二进制默认仍为 `127.0.0.1:8000`，无需改变已有本机启动命令。容器 Dockerfile 的 CMD 显式传入以下参数，声明 `EXPOSE 8000`；EXPOSE 本身不发布宿主机端口或创建 Service：

```text
ops-core -config /etc/ops-core/config.json -listen 0.0.0.0:8000 -allow-non-loopback
```

- `-listen` 接受数值 IPv4/IPv6 加端口；IPv6 写为 `[::]:8000`。`localhost` 固定归一化为 `127.0.0.1`，其他主机名、空主机、URL、组播、链路本地地址、IPv6 zone 均拒绝，不进行监听地址 DNS 解析。
- 未传 `-allow-non-loopback` 时只允许回环地址。非回环要求 `mode=local` 或 `production` 且 `enable_local_adapters=false`；test 模式一律不能对外监听。`local` 是现有单节点运行模式，不等于已批准公司环境；production 的日志、HA、真实凭据等既有门禁继续生效。
- 端口须为十进制 1–65535；回环保留 `:0` 动态端口供隔离测试。地址与模式拒绝在日志/凭据/数据库初始化之前发生，错误不回显输入值。该开关不等于平台网络授权，不提供身份、不跳过鉴权，也不将转发头作为员工身份。
- BEE Service 的 targetPort 和 HTTP 探针端口应与实际监听端口一致。本例沿用 Core 的 8000；平台若要求其他端口，应覆盖完整容器参数并相应调整 Service/探针。域名指向平台入口，不能填入 `-listen`；UAC 的 public_origin/redirect_uri 继续使用批准的外部 HTTPS 域名。
- Core 当前提供内部 HTTP，外部 HTTPS 由公司既有网关终止。平台须限制 Pod 端口到批准的网关/Service/探针来源。此次不修改网关、ACL、Ingress 或 BEE 设置。
- 回退监听：覆盖启动参数为 `-config /etc/ops-core/config.json -listen 127.0.0.1:8000`；相应流量需同 Pod 代理才能到达回环。二进制版本回退按平台流程执行，不修改数据结构。

隔离组件测试：`go test -count=1 ./cmd/core`。`TestContainerListenerTCP` 仅在无宿主机端口映射的临时 Linux 容器设置 `OPS_CORE_TEST_CONTAINER_LISTENER=1` 后运行，使用合成 SQLite 与真实 Core HTTP handler，比较回环/通配监听的容器 IP 可达性、健康路径和匿名拒绝、关闭后端口释放；它不宣称生产 CLI 的 OSVault/数据库启动已通过。真实 BEE 监听/探针、OS Secret 和 UAC 集成仍待独立验收。

## 内置 SIT 配置与域名

任务 `OPS_CORE_BEE_BUNDLED_CONFIG_V1`：用户批准将非秘密配置放进镜像。[bee-sit.json](../config/bee-sit.json) 固定已确认 PostgreSQL 地址、5432 端口、rsc-1zu 库及 u_rsc1zu_sit 用户；按用户确认未启用 TLS 设置 sslmode=disable，无自动降级。此配置仅适用于该 SIT，不能复用于生产。

构建沿用公司 Jenkins 主机 Go 编译。build-bee.sh 在干净提交中替换唯一 `@CORE_SOURCE_SHA@`，生成 config.json 和独立摘要；配置缺失、标记异常或编译失败停止打包。构建不读取运行秘密或未来域名；镜像只 COPY 五个白名单产物，两处 USER 均为 vmuser，Jenkinsfile 原字节保持。

仅此配置显式启用 `bee_public_origin_env=OPS_CORE_PUBLIC_ORIGIN`。LoadConfig 在日志、秘密和数据库访问前读取这个普通变量，要求 `https://主机[:端口]`，无用户信息、路径、查询、片段。缺失报 BEE_PUBLIC_ORIGIN_REQUIRED，非法报 BEE_PUBLIC_ORIGIN_INVALID；不根据请求头或 envID 猜域名。只允许 production 模式、bee-env、SIT 单实例和本地适配器关闭。未启用该字段的旧配置不读取变量，原 HA JSON 摘要保持。

文件的 public_origin、oidc_redirect_uri、post_logout_redirect_uri 留空，同时填写会拒绝。加载后分别为域名、`域名/api/core/v1/auth/callback`、`域名/`，有效值进入原 HA 契约摘要。Issuer/client 沿用已有本机 SIT 注册，BEE 新回调仍需 UAC 加白及真实验证，不能把 localhost 回调搬到容器。

取得域名后补普通变量并重新发布，无需重编译。首次登记 HA 前使用最终域名；已登记环境更换域名/源码时，停止旧实例并使用同一配置和原密钥受控续登记，不能删除契约绕过校验。变量不热更新运行进程。

待完成的目标环境工作：

1. Portal 可按其独立流程先提供静态页面并取得 HTTPS 域名；网关同域 `/api/core/` 转发到 Core Service:8000，UAC 登记准确回调和退出地址。域名未知时镜像可构建，默认服务启动明确拒绝。
2. 核实 PostgreSQL 实际版本、网络和权限；单独批准后显式迁移 0001–0008，再 register-ha-contract。本任务不连公司库、不迁移、不登记、不创建管理员/品牌。
3. 六项秘密开启 BEE“秘钥类型”，部署后验证注入。vmuser 需要同文件系统的持久日志/归档卷，路径对齐配置。
4. Core 在端口 8000 上同时支持 BEE 默认的 `/customize_health` 和 `/health/ready`，两者执行相同的就绪检查。可单独配置存活探针时使用 `/health/live`。
5. `/service/data/ops-core/files` 只是保留位置，`sit-files-unconfigured` 明示正式文件适配未接入；不创建 NAS、不启用本地适配器、不把容器临时盘当共享存储。操作者名单未配置，不赋予共享 vmuser 员工或品牌登记权。

数据库指纹 `4db16ad7d5ebac40a93cdf2d5bd6f3375d89e4baac585a4a6f91576cc33756cb` 只识别连接配置，不证明物理服务器、连接或迁移成功。纯指纹命令也会先校验最终域名；不得用伪造域名绕过真实启动。配置变更后重算指纹并审核。

本地回归和无网络替代镜像检查不代表公司基础镜像、数据库、UAC 或部署通过。新版本由 PR 审核合并后在 BEE 构建、推送及读回；本任务不追加扫描、不提交部署。

## 启动失败诊断

容器反复重启时，先取失败实例上一轮的日志：

```powershell
bee k8s pod logs --cluster aliyun-sh-k8s-test-cluster --namespace sit --pod-name <本次发布的Pod名> --previous true --tail-lines 20
```

`serve`（默认命令）的启动错误会以一行固定码写入 stderr，进程退出码为 1。错误码标记失败环节，原始错误和配置值不进入该行。

| stderr | 优先核对 |
|---|---|
| `CONFIGURATION_REQUIRED` / `CONFIGURATION_UNAVAILABLE` / `CONFIGURATION_INVALID` | 配置参数、容器内文件可读性、JSON 和配置约束 |
| `BEE_PUBLIC_ORIGIN_REQUIRED` / `BEE_PUBLIC_ORIGIN_INVALID` | 当前部署是否注入了有效的 HTTPS Portal origin |
| `LOGGING_CONFIGURATION_REQUIRED` / `LOGGING_CONFIGURATION_INVALID` / `LOGGING_STARTUP_FAILED` | 日志配置、日志及归档目录权限、目录锁和启动事件写入 |
| `LOGGING_WRITE_FAILED` / `LOGGING_SYNC_FAILED` / `LOGGING_CLOSE_FAILED` | 活动日志文件写入、磁盘同步或关闭句柄失败，核对日志卷空间、权限和 I/O 状态 |
| `LOGGING_ROTATION_FAILED` | 核对旧日志的修改日期和大小，以及活动文件和归档目录的挂载 ID 与写权限 |
| `SECRET_PROVIDER_UNAVAILABLE` | 密钥提供器初始化和所需变量绑定，仅核对名称与注入状态 |
| `DATABASE_UNAVAILABLE` | 核对数据库配置和凭据引用。旧版本也对驱动错误输出此码 |
| `POSTGRES_DNS_FAILED` / `POSTGRES_NETWORK_UNREACHABLE` / `POSTGRES_CONNECTION_REFUSED` | 从 Core 所在 Pod 核对域名解析、网络路由或目标端口监听 |
| `POSTGRES_CONNECT_TIMEOUT` / `POSTGRES_CONNECTION_CLOSED` | 建连或握手超时、连接提前关闭。结合该次 Pod 和数据库端记录定位 |
| `POSTGRES_TLS_FAILED` | 驱动报告了可识别的 TLS 证书、记录或告警错误，核对双方 TLS 配置 |
| `POSTGRES_SQLSTATE_28P01` / `POSTGRES_SQLSTATE_28000` | 服务端报告密码认证失败或授权规则拒绝，核对账号、凭据绑定或服务端访问策略 |
| `POSTGRES_SQLSTATE_3D000` / `POSTGRES_SQLSTATE_42501` | 服务端报告库名不存在或权限不足，核对目标库与账号授权 |
| `POSTGRES_SQLSTATE_53300` / `POSTGRES_SQLSTATE_57P03` | 服务端连接数受限或暂时不能接受连接 |
| `POSTGRES_SERVER_REJECTED` / `POSTGRES_CONNECT_UNCLASSIFIED` | 其他服务端错误或尚未分类的驱动错误。记录 Pod、镜像和时间以便核对服务端日志 |
| `APPLICATION_CONFIGURATION_INVALID` | 数据库打开后的应用初始化，包括所需表结构、密钥和 HA 契约 |
| `LISTEN_ADDRESS_INVALID` / `APPROVED_LOOPBACK_LISTENER_REQUIRED` / `NON_LOOPBACK_REQUIRES_RUNTIME_CONFIGURATION` / `LISTEN_FAILED` | 监听参数、监听策略和端口占用 |
| `FILE_STORAGE_UNSUPPORTED` | 本地模式下的上传存储能力检查 |

参数解析、维护命令和未分类的运行期错误仍统一输出 `OPERATION_FAILED`。先按错误码做只读核对，数据库迁移、HA 登记等写操作走各自的授权流程。

## 上海 SIT 首次发布

1. 完成公司 main 构建后，核对镜像对应的 **40 位公司 Git 提交 SHA** 和随镜像打包的 `ha.expected_database_fingerprint`。核对连接的库为本次批准的 Core 专用库，目标 schema 为 `public`，应用数据库账号具备建表权限。
2. 仅在 `rsc-1zu / ops-core / sit` 增加普通环境变量 `OPS_CORE_SIT_FIRST_INIT`。值由三项组成：`<40位公司提交SHA>@<64位数据库指纹>@<RFC3339到期时间>`。建议选择发布后约 30 分钟的 UTC 时间，程序最多接受未来一小时。密码和密钥沿用 BEE 的秘密变量。
3. 发布同一镜像。一个副本输出 `FIRST_INIT_APPLIED`，其余副本等待后输出 `FIRST_INIT_ALREADY_COMPLETE`。以这些回执、Pod Ready 和端口 8000 的 `/customize_health` 返回 200 验收。只有事务提交后才输出成功回执。
4. 验收后删除首次初始化变量，使用同一镜像进行普通发布，使 Pod 取得常规配置。过期或属于旧版本的请求只进入普通服务启动；直接运行 `serve` 始终忽略此变量。初始化窗口内如需清库、恢复或变更数据库目标，先撤销变量并使之对运行配置生效。

`FIRST_INIT_EXISTING_SCHEMA_REQUIRES_REVIEW` 或 `FIRST_INIT_EXISTING_CONTRACT_REQUIRES_REVIEW` 时，先只读核对目标、迁移记录和 `id='core'` 的契约。已有部分数据、缺契约或契约不匹配均须人工核实。`FIRST_INIT_COMMIT_UNCONFIRMED` 表示提交回执不确定，读回数据库状态后再决定后续操作。首次发布不会初始化管理员、改动 UAC 或续签旧版本的契约。

开发验证可用 Python 3.11+ 运行 `scripts/verify_bee_first_release.py --core <本地同平台的已嵌入40位源码SHA的可执行文件> --pg-bin <PostgreSQL工具目录> --result <结果JSON>`。脚本创建并关闭独立的本机临时库，使用合成身份和回环监听。

## 上海 SIT 首位管理员

在专用库已建表、首次部署契约已登记且没有员工时使用。此路径只适用于已核实 UAC 登录名与小写工号相同的首管。发布前核对当前运行镜像和新构建的公司源码 SHA。在 BEE 的 Core SIT 普通变量中单次设置 `OPS_CORE_SIT_FIRST_ADMIN`，值的格式如下：

```text
<新镜像完整SHA>@<数据库指纹>@<RFC3339到期时间>|<当前登记的旧镜像完整SHA>|<小写工号>|<UAC登录名>|<姓名>
```

到期时间取未来 30 分钟，最长一小时。数据库首次建表变量须为空。两个版本必须使用相同的部署参数、密钥与 schema；进程在同一个事务内核对完整旧契约、检查空员工门禁、登记员工和域账号、写审计，并将契约推进到新版本。旧副本在切换期间可能短暂返回 503。

读取新 Pod 的 `FIRST_ADMIN_ENROLLED` 或匹配状态的 `FIRST_ADMIN_ALREADY_ENROLLED`，确认 Ready 后删除该变量并用相同镜像普通发布。遇到 `FIRST_ADMIN_EXISTING_STATE_REQUIRES_REVIEW`、`FIRST_ADMIN_CONTRACT_MISMATCH` 或提交回执不确定时，须核对已有状态。既有员工的启用或升权需走原管理流程。首次登录由员工本人在 Portal 完成，以 `/api/core/v1/me` 的工号及超管标志验收。

本地 PostgreSQL 升级演练在原 `verify_bee_first_release.py` 命令增加 `--admin-upgrade-core <新版本本机二进制>`，`--core` 传入旧版本。夹具只使用合成身份。

## 上海 SIT 日志挂载与版本更新

BEE 的启动钩子会创建 `/service/mount/app/sit/rsc-1zu/ops-core/<POD_IP>`，授予 `vmuser` 写权限，并将标准日志入口链接到该目录。Core 最多等待 20 秒，核对链接目标后才打开日志文件。`LOGGING_MOUNT_NOT_READY` 表示等待超时，`LOGGING_MOUNT_INVALID` 表示链接校验失败。归档目录不可用返回 `LOGGING_ARCHIVE_DIRECTORY_UNAVAILABLE`，另一个进程持有日志写锁时在 Linux 返回 `LOGGING_WRITER_LOCK_HELD`。

上海 SIT 的 `bee-start` 在该 Pod 日志目录下使用 `.archive/` 保存轮转日志。这样跨日重启、回收 Pod IP 或达到大小阈值时，旧文件都在原挂载点内原子重命名。BEE 仍从原入口采集活动日志。配置文件中的 `archive_dir` 保留原值，供常规日志入口使用，避免改变现有部署参数。SIT 验收须覆盖重新使用有旧日志的 Pod 目录，确认旧文件保留、新 `started` 事件可采集以及两个副本均就绪。归档采集排除和外部保留策略仍需在目标环境核对。

1. 构建新镜像后，核对公司 main 的完整提交号、数据库指纹和上次已登记的完整提交号。确认旧的 `OPS_CORE_SIT_FIRST_INIT` 和 `OPS_CORE_SIT_FIRST_ADMIN` 已清除。
2. 在 BEE 的 Core SIT 设置一次性普通变量 `OPS_CORE_SIT_SOURCE_RENEW`，格式为 `<新完整SHA>@<数据库指纹>@<UTC到期时间>|<旧完整SHA>`。使用 RFC3339 UTC 时间，选择覆盖本次发布的窗口，最长一小时。
3. 仅发布 Core 到目标 SIT 集群。进程打开日志和数据库后检查部署契约。首次更新返回 `SOURCE_RENEWED`，读回已经匹配的新契约返回 `SOURCE_ALREADY_RENEWED`。若报契约不匹配，核对版本和配置，保留现有数据。
4. 核对新镜像的所有副本通过端口 8000 的就绪探针，移除一次性变量。同版本普通启动可再次验证就绪，日常 `serve` 不读取续登记变量。

隔离测试在首管升级演练命令后附加 `--renew-core <第三个版本的本机二进制>`。脚本校验并发回执、员工和迁移记录、单次审计以及移除变量后的就绪情况。

### 上海 SIT 随版本初始化品牌

批准本次品牌导入的 BEE 发布人员在现有续登记值末尾加上已确认的 Core 超管工号，格式为：

```text
<新完整SHA>@<数据库指纹>@<UTC到期时间>|<旧完整SHA>|<批准人的Core超管工号>
```

请将 Core 工号与本次批准记录核对。运行时从发布配置取得工号，并查询有效的 Core 超管记录。数据库审计将实际执行人记为 BEE 发布服务，并记录批准工号。BEE 发布审批和 Core 员工超管校验各自生效。

Core 在一个事务中校验前序部署契约、导入内嵌的 26 个候选品牌、记录导入回执，再续登记源码版本。已有品牌按展示名匹配并保留原 ID。若发布报告品牌冲突或授权有误，核对原因后再重试。若提交结果不确定，先查版本登记、品牌管理目录和审计回执。

验收时核对两个副本就绪、26 个候选均已启用、组合别名可查到对应品牌，并读取唯一的 deployment.brand.initialize 审计记录。发布后按普通续登记流程移除限时变量即可。进程重启期间如果标记仍有效，会读取已有回执并保留后续品牌维护结果。

本地 PostgreSQL 并发演练在 --renew-core 后增加 --initialize-brands。

## ToryBurch 渠道周报本地验证

在 backend 目录执行 `go test -mod=readonly -count=1 -run '^TestChannelWeekly' ./internal/core`，再加 `-tags baseplatform` 核验基础版对其他业务的隔离。用例只使用合成员工、内存数据库、独立工作区和临时文件，覆盖授权、字典来源、不可修改的规则版本、文件隔离、耗时与审计。详见[接口说明](API_CONTRACT.md#toryburch-weekly)。这里不配置正式工作区，不自动修改品牌、权限或部署环境。

## P1 字段字典配置

将字典 JSON 保存在 Core 服务账号可读的目录，在 Core 配置加入以下片段。示例品牌 ID、字典键均为合成值，接入时替换成目标环境已核实的品牌 ID 和文件中的精确键。可用 PowerShell 的 `(Get-FileHash -Algorithm SHA256 -LiteralPath $catalogPath).Hash.ToLowerInvariant()` 计算摘要。

```json
{
  "field_dictionary": {
    "catalog_file": "D:/ops-data/field-dictionary.json",
    "catalog_sha256": "<64 位小写 SHA256>",
    "brands": { "synthetic-brand-a": "示例品牌甲" }
  }
}
```

字典顶层为按品牌键组织的对象，每个值为映射数组。文件上限为 32 MiB，每条映射须包含以下 12 个字符串属性。来源缺少校验口径时保留空字符串。一个品牌键只绑定一个 Core 品牌 ID。以下为最小合成示例。

```json
{
  "示例品牌甲": [{
    "mapping_id": "source_product_name", "field_id": "product.name",
    "scope": "shared_candidate", "field_name": "商品名称", "report": "商品清单",
    "category": "原始输入", "source_field": "品名", "definition": "来源记录中的商品名称",
    "type_unit": "文本", "rule": "", "source_location": "样表.xlsx / 商品!B1",
    "status": "draft"
  }]
}
```

接入新品牌时增加该品牌的映射数组和品牌 ID 绑定，给相应 P1 应用注册 `dictionary.read` 并通过已有授权流程授予员工。核对来源、类型、单位、粒度及适用口径后，逐条更新审核状态。已有映射 ID 应随记录保留。变更字典时生成新摘要，保留旧文件和配置以便回退，重启 Core 后核对接口返回的版本。HA 环境按现有配置契约流程核对摘要。品牌真实映射文件单独交付。

### PostgreSQL 字典维护

1. 使用已批准非秘密配置启用 `"field_dictionary":{"storage":"postgresql"}`，设置专用的 `field_dictionary_operators`，将已批准的 OS 操作身份映射到当前有效的 Core 超管。发布前先演练 `0008` 到 `0009` 迁移与 HA 契约切换。
2. 在获准目标执行显式 `-command migrate`。输入文件和摘要沿用上述格式，以 `field_dictionary` 的值作为独立导入描述文件。通过 `-command import-field-dictionary -dictionary-version <版本> -dictionary-source <描述文件> -expected-database-fingerprint <已批准指纹>` 导入。
3. 使用 `-command publish-field-dictionary -dictionary-version <版本> -expected-active-version <当前活动版本> -reason <原因代码> -expected-database-fingerprint <已批准指纹>` 发布。首次发布时活动版本为空。回退指定历史版本，仍需填当时的活动版本。验证接口的版本和摘要，P1 通过获批脱敏样表复核业务结果。

### P4 归档与任务看板联调

- `shared_nas_root` 指向两副本均可访问的专用现有 NFS 目录。Linux 生产模式检查实际文件系统，启动探测同卷 rename 和 hard link，定时恢复未决上传。当前公司挂载路径、文件容量、网关限制及真实跨副本读回须在 SIT 验收。
- `shared_workload` 配置一个服务 ID 和独立秘密引用 `signing_key_ref`。BEE 保密绑定只接受专用版本化键 `OPS_CORE_SHARED_TASK_KEY_V<n>`。真实首次认证和任务绑定渠道仍待确认和装配。组件测试的合成适配器仅在隔离模式使用。
- `task_dashboard` 分别配置 `p1` 和 `p4` 的 HTTPS 内部 origin、brand_id、application_id、secret_ref。同一业务容器可复用 origin，两个指标端点使用各自只读凭据。BEE 保密引用绑定 `OPS_CORE_P1_TASK_METRICS_TOKEN` 和 `OPS_CORE_P4_TASK_METRICS_TOKEN`。真实凭据发放、上游样例和路由联调待完成。
- 除下列已绑定到旧镜像的 NAS 首次启用外，SIT 限时续登记用于源码换版。其他配置和 schema 切换需单独验证部署契约，并准备恢复路径。

### 上海 SIT 文件存储

1. 在 BEE 分别核对两个 Core 副本的卷类型、NFS 导出及容器路径。镜像设置 `shared_nas_root=/service/data/ops-core/files`，部署配置版本为 `bee-sit-nas-v1`，存储标识为 `rsc-1zu-ops-core-sit-nas`。沿用现有 PostgreSQL 连接、迁移账本和凭据。
2. 按 [上海 SIT 日志挂载与版本更新](#上海-sit-日志挂载与版本更新)发布。首次启用的旧完整源码必须是 `28944e786fb97dd13ac52637c41cb62bd7c95434`。候选只将 NAS 根目录、部署配置版本和存储标识一并更新，并按新旧完整摘要匹配数据库登记。
3. 每个副本启动时检查原有 NFS 挂载，写入、重命名、硬链接并读回一份临时文件。失败返回 `FILE_STORAGE_UNSUPPORTED`，且该进程尚未推进数据库续登记。若新副本已完成续登记，先核对回执和当前运行版本，再选择经审核的恢复版本。单独回滚镜像不能恢复登记。
4. 确认两副本就绪后清除限时续登记变量，用同一镜像再发布一次。工作负载认证配置就绪后，P4 用合成原表和结果包验证授权、文件 ID、跨副本下载和 SHA-256。

## BIORE_WEB_REVIEW_V1 配置与 SIT 验收交接

共享归档适配器按环境显式启用。为 shared_workload 配置 service_id（上海 SIT 契约为 ops-business-shared-sit）、signing_key_ref 和 verifier_ref，并在 secret_provider.bindings 中分别映射至 OPS_CORE_SHARED_TASK_KEY_V1 与 OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256。前者为独立 32 字节签名密钥的标准 Base64；后者为 P4 使用的 32 字节随机值无填充 Base64URL 字符串再做 SHA-256 的小写十六进制摘要。Core 无需 P4 的原始秘密。

运维按既有审批流程预演配置变更、显式 migrate 和 HA 配置注册/轮换，验证两副本的版本及受控变量一致。留给指定员工在 SIT 验收普通员工确认、失效身份、5 分钟任务令牌、NAS 跨副本读取。真实 Agent 运行身份和 RuntimePolicy 仍须按中心运行契约完成登记；任务令牌只能用于规定的服务操作。

双副本验收在既有 SIT 已完成初始化的基础上显式配置 `ha.deployment_environment=sit`、`ha.replicas=2`、新 `ha.config_version`、受控的 `shared_workload.verifier_ref` 和相同的 `shared_nas_root`。两副本使用同一套静态引用、NAS 卷和数据库登记。新版本的 `migrate` 显式建立 0010；经审批的 `renew-ha-contract` 登记新整体配置。后续只换源码时可沿用受限的 BEE source renewal。内置单副本模板继续作为旧部署默认，首次数据库初始化与首次管理员登记继续按独立的单副本流程执行。

## 碧柔品牌工具集

在现有 Core 的 `shared_nas_root` 下准备 `brand-toolkits/biore`。发布时先放置不可变的 `<sha256>.zip`，核对文件大小及 SHA-256，再在同目录原子替换 `catalog.json`。清单的 `brand_id` 使用登记的碧柔品牌 ID，`items` 包含 `id`、`version`、`sha256`、`size`。允许 `biore-worker` 和 `biore-chrome` 各至多一条。Core 运行账号应具备目录及文件读取权限，工具包的写权限由发布侧管理。

用有 `view` 权限的员工会话读工具集并下载，对照目标版本、大小和 SHA-256。使用隔离临时目录和 SQLite 运行 `go test ./internal/core -run '^TestBioreCoreToolkit' -count=1`。上海 SIT 的 NAS 目录发布、Core 副本和 Portal 员工会话联调另行核对。

## 任务工作区配置和迁移

首批试点可为 `shared_workload.workspace_scopes` 增加条目。每条填写 `module_id`、`application_id`、`brand_id` 和 `verifier_ref`。ANF/HCO 与 BAPE 的 P4 条目须有对应的 `shared_workload.review_pilots` 品牌应用配置。碧柔 P1 使用 `p1-biore-daily-report`。若 P1 任务使用 Core 报告绑定，条目须填写与绑定一致的 `report`。

BEE 以 `secret_provider.bindings` 将每条范围的 `verifier_ref` 绑定到形如 `OPS_CORE_TASK_WORKSPACE_<UPPER_ID>_SECRET_SHA256` 的独立变量。每个授权范围使用不同的 32 字节随机值，由功能服务持有无填充 Base64URL 表示，由 Core 持有该表示的 SHA-256 小写十六进制摘要。归档鉴权、碧柔 P4 已有工作区和其他范围均继续使用各自的凭据。

已登记 0011 的部署继续使用现有工作区表。未登记的部署使用同一显式 `migrate` 入口。开通范围及更新凭据摘要均影响 HA 契约，两个副本通过已有配置续登记流程使用同一授权配置。

在双副本部署之前核对版本、数据库和工作负载校验配置。为 `shared_workload.workspace_verifier_ref` 另建受控秘密引用，通过 BEE 映射到 `OPS_CORE_P4_BIORE_WORKSPACE_SECRET_SHA256`。其值为 P4 `OPS_P4_BIORE_WORKSPACE_SECRET` 的 SHA-256 小写十六进制摘要。P4 值使用独立随机 32 字节的无填充 Base64URL 编码，Core 拒绝与共享归档校验值相同的配置。工作区校验值和引用纳入 HA 配置登记。

同时配置 `shared_workload.verifier_ref` 和 `shared_workload.workspace_verifier_ref` 后，显式 `migrate` 顺序执行任务绑定 0010 和任务工作区 0011。按现有批准流程迁移并进行 HA 续登记。0011 增加一个可选账本版本，运行旧版 Core 无法接受该账本，切换前应停止旧副本并制定恢复方案。仅启用归档校验时，旧绑定功能仍可启动，新工作区路由返回不可用。

### Bee 滚动启用上海 SIT 工作区

`OPS_CORE_BEE_WORKSPACE_ROLLOUT_V1` 使用同一镜像做两轮滚动切换，适用范围为上海 SIT 的 `bee-sit-nas-v1` Core。该版本的旧实例会逐请求比对 HA 登记。过渡模式校验当前契约和同镜像计算出的唯一后继契约，使已就绪的过渡副本在登记后仍可服务已有功能。

1. Jenkins 构建锁定源码和安装清单。BEE 将镜像推到上海仓库后核对摘要。数据库、HA 登记和 NAS 写入在容器发布阶段执行。
2. 通过受控的 SIT 配置准备 `OPS_CORE_SHARED_TASK_KEY_V1`、`OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256` 和 `OPS_CORE_P4_BIORE_WORKSPACE_SECRET_SHA256`。两份 P4 凭据分别生成并受控保存，Core 保存对应校验摘要。签名密钥独立于现有 HA 根密钥。启用 `OPS_CORE_SIT_WORKSPACE_MODE=bridge`，按原流程给新源码设置一次性 `OPS_CORE_SIT_SOURCE_RENEW`，执行首轮 BEE 发布。两个副本均须运行同一目标镜像，通过就绪检查，并记录 `WORKSPACE_ROLLOUT_BRIDGE_READY`。
3. 清除源码续登记参数。设 `OPS_CORE_SIT_WORKSPACE_MODE=active` 并设置一次性 `OPS_CORE_SIT_WORKSPACE_ACTIVATE=<镜像完整源码SHA>@<数据库指纹>@<UTC到期时间>`，有效期最长一小时。发布相同镜像。进程校验旧登记和数据库身份，持 PostgreSQL 迁移锁发布已校验工具包，并在同一事务中提交 0010/0011 和新 HA 登记。另一副本核验既有登记。预期日志为 `WORKSPACE_ROLLOUT_ACTIVATED` 与 `WORKSPACE_ROLLOUT_ALREADY_ACTIVE`。
4. 核对两副本均就绪及工作区接入，清除 `OPS_CORE_SIT_WORKSPACE_ACTIVATE`，保留 `active`，再发布同版本确认可正常启动。安装包由 Core 从现有 NAS 的 `brand-toolkits/biore` 提供。迁移未提交时可继续用已就绪的过渡镜像。提交后配置恢复须保留同版本过渡能力并核对当前登记。旧于过渡镜像的版本不能直接回滚。

应按实际发布阶段判断故障。过渡阶段失败先保留当前运行副本。启用阶段若未确认提交，先查发布日志和登记结果。NAS 安装包不可变，重复发布同一清单复核后成功。不同旧清单或不可变文件校验失败须排查对应目录。

容器镜像构建时用同一运行镜像和非 root 用户，在镜像临时目录演练安装包发布与重放。上海 SIT 失败时查看容器日志的 `TOOLKIT_*` 步骤码，分别判断镜像校验、NAS 目录、发布锁、文件写入及清单切换。

用隔离 SQLite 执行 `go test ./internal/core -run '^TestBioreTaskWorkspace' -count=1`。上海 SIT 需核对真实数据库版本、驱动配置和隔离权限、两个 Core 实例共同读写、冲突恢复，并验证现有 P4 数据的迁移结果。

### Bee 滚动启用 ADR-023 首批试点

适用前提是上海 SIT 已完成碧柔 P4 工作区启用，完整部署源码为 `3281b3aba7bc5d248d36a7108f0409e958c86fc6`，数据库已登记 0010/0011。新镜像保留现有碧柔签名密钥、凭据和工作区配置版本，增加 ANF、HCO、BAPE 和碧柔 P1 四个独立工作区范围。通过 Bee 秘密分别提供 `OPS_CORE_TASK_WORKSPACE_ANF_SECRET_SHA256`、`OPS_CORE_TASK_WORKSPACE_HCO_SECRET_SHA256`、`OPS_CORE_TASK_WORKSPACE_BAPE_SECRET_SHA256` 和 `OPS_CORE_TASK_WORKSPACE_BIORE_P1_SECRET_SHA256`。摘要原值由对应功能服务在其环境中持有。BAPE 安装包需由目标镜像提供并通过镜像内发布演练。

1. 设置 `OPS_CORE_SIT_WORKSPACE_MODE=pilot-bridge` 后发布。保留现有碧柔三项工作负载秘密，移除此前的首次发布、源码续登记和工作区启用请求。新副本按旧登记提供碧柔服务，校验新范围及独立凭据配置。通过 Bee 确认所有副本已切换到目标镜像、输出 `PILOT_WORKSPACE_BRIDGE_READY` 且 `GET /customize_health` 返回 200。旧镜像副本全部退出后再进入下一步。
2. 在同一镜像上设置 `OPS_CORE_SIT_WORKSPACE_MODE=pilot-active` 和 `OPS_CORE_SIT_WORKSPACE_ACTIVATE=<镜像完整源码SHA>@<数据库指纹>@<UTC到期时间>`。请求有效期最多一小时。Core 锁定 PostgreSQL 登记，核对数据库、精确旧契约及已登记的工作区表，发布 ANF、HCO、BAPE 各自的安装包到 Core NAS，再提交新源码和新范围摘要。成功日志为 `WORKSPACE_ROLLOUT_ACTIVATED`。另一副本核验同一登记，输出 `WORKSPACE_ROLLOUT_ALREADY_ACTIVE`。
3. 确认所有副本输出 `PILOT_WORKSPACE_ACTIVE_READY` 且就绪检查返回 200。清除启用请求，保留 `pilot-active`，用同一镜像做无写入重启验证。在 Portal 的对应品牌工具集中，用有权限的员工会话核对 ANF、HCO、BAPE 的安装目录、版本和下载摘要。

若启用失败，核对 Bee 日志和数据库登记状态。登记提交前可保留目标镜像的 `pilot-bridge` 副本。已复制的安装包可在同一不可变清单下安全重试。提交后只使用支持新登记的镜像，目标镜像的 `pilot-bridge` 仍支持原碧柔工作区。以后若变更已登记源码或范围，先建立相应的有界续登记契约。
## BAPE 安装包的 Core NAS 发布

功能仓准备活动复查本机工具、V24 核验工具和 P4 Windows 执行程序。镜像构建输入位于 `delivery/core-release/pilot`。`archives` 保存由 SHA-256 标识的 ZIP 分片，`catalogs/{anf,hco,bape}` 分别保存品牌应用目录与校验清单。共享的执行程序只组装一次。

Core Dockerfile 将分片组装到 `/opt/ops-core-release/pilot-toolkits`，核对各品牌的两个 ZIP 和目录摘要，再以 UID/GID 700 演练首次发布和幂等重放。发布先保存校验通过的不可变 ZIP，再原子替换并读回 `brand-toolkits/<品牌ID>/<应用ID>/catalog.json`。任一品牌发布失败时，续登记不会推进。已经发布的品牌目录可按相同摘要重放。

V24 安装包不含历史店铺的导出契约、验证证据或员工信息。现场负责人通过员工环境配置本期已批准的店铺契约、证据和设备身份。

该范围的员工需要应用 `view` 权限。变更应用配置后从任一 Core 副本核对目录和下载摘要，并检查另一品牌的拒绝行为。

### 首批 P4 试点工具集兼容

ANF 和 HCO 的 `p4-anf-hco-review` 从各自 NAS 品牌目录提供 `anf-hco-review-tool` 和 `p4-pilot-worker`。BAPE 仅提供 `bape-catalog-collector`。构建从现有基础包与增量重建已批准 ZIP，在镜像内校验摘要后将它复制到只读目录。员工下载前 Core 再核对完整摘要。切换 BAPE 下载使用正常镜像发布，原有 NAS 目录可继续按其他品牌的既有流程维护。

Portal 使用既有品牌工具集接口获取员工采集包，按清单内下载地址请求并校验摘要。发布后在具有对应品牌权限的员工会话核对下载内容。隔离环境可运行 `go test ./internal/core -run 'Test(BioreCoreToolkit|BapeApplicationToolkit|AnfHcoApplicationToolkit)' -count=1`。

## P4 跨电脑接单候选验证

定向检查为 `go test ./internal/core -run TestPortableReviewSessions -count=1`。测试使用两个 Core 应用实例、隔离 SQLite、两次独立员工登录和合成复核任务。受控配置设置 `portable_review_sessions: true` 时，既有 `migrate` 命令在任务绑定迁移后显式安装 0012。Bee 现有镜像配置保持该选项关闭。上海 SIT 的 HA 续登记、迁移执行、关闭证据接入及员工测试需使用后续已批准的发布候选。

`portable_review_closure_scopes` 仅接受已登记在 `shared_workload.review_pilots` 的唯一品牌与应用组合。Core 从现有工作负载信任启动 P4 收尾服务，Portal 通过当前员工权限读取同一范围的开通状态。上海 SIT 的兼容配置按旧登记运行，启用配置选择 ANF、BAPE 并将精确范围纳入 HA 摘要。定向回归同时运行 `go test ./internal/core -run 'PortableReview|SITWorkspace' -count=1`。

使用合成身份验证登录诊断可运行 `go test ./internal/core ./internal/logging -run "Test(Login|SuperadminUACEnrollmentThroughLogin)"`。测试覆盖浏览器标记、过期、重复回调、首次和后续匹配、会话与审计写入回滚，以及日志序列化字段限制。

<a id="feishu-notifications"></a>
## 飞书发送组件候选

internal/feishu 提供企业自建应用的通讯录查询与卡片发送组件。仅连接飞书官方 HTTPS 域名，取得并缓存应用访问令牌，支持个人 open_id 与群 chat_id，拒绝重定向。调用者负责已授权的接收对象、持久化投递编号和正文。不同接收对象或事件必须使用不同编号。ACCEPTED 表示飞书返回有效消息编号，不能证明接收方已读。断线、歧义响应等保留 UNKNOWN，组件不自动重发。

上线前核对 [飞书员工筛选](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/directory-v1/employee/filter) 的 directory:employee:list、工号 work.job_number、人事状态 work.staff_status、激活状态 base.active_status 和离职状态 base.is_resigned 的读取权限及通讯录可见范围。应用可用范围不能证明这些权限。另需已授权机器人发送能力和可信人事工号来源。先核实 0027 迁移及历史绑定，未授权时不得填入真实工号、绑定或发送消息。应用密钥仅由服务端密钥管理注入，不写入仓库或浏览器页面。

隔离验证使用 go test ./internal/feishu -count=1 和 go vet ./internal/feishu，HTTP 由内存传输替身提供，不访问真实飞书。

## A15 自动触发接线候选

已新增提醒持久化、员工接口、回执反查和主进程后台接线。配置 task_notifications 使用 app_id 和 secret_ref；采用 bee-env 时，secret_provider.bindings 必须将该 secret_ref 独立映射至 OPS_CORE_TASK_NOTIFICATION_APP_SECRET，并由平台按秘密变量注入。未配置通知时不读取该变量，不能保留多余映射；缺值或角色错配会拒绝初始化。不得把真实密钥写入配置或输出。须先通过受信途径配置当前员工/品牌/应用的接收绑定，显式执行 migrate 顺序安装 0022_platform_task_notifications、0023_task_notification_requests 和 0027_feishu_employee_identities。0023 保留旧提醒值并回填原显式请求摘要；启动不自动迁移。未在上海 SIT 执行配置、迁移或部署。

定向验证使用 go test -tags baseplatform ./internal/core -run TestTaskNotifications -count=1。PostgreSQL 并发验收使用独立无网络合成库，真实飞书端到端验收另外绑定固定源码、明确获准的接收对象与单次投递证据。后台启动方法不依赖浏览器轮询。

A17 立即提醒无需前端提供 remind_at；该字段省略时服务端排队，immediate 响应标记立即模式。幂等回执重放后按 result_ref.execution_id 回读通知并确认原操作，不新建重复提醒。命令迁移及启动门禁验证：go test -tags baseplatform ./cmd/core -run TestTaskNotificationExplicitMigrationCLI -count=1。所有定向测试使用合成发送器，不发送真实飞书消息。

## 员工执行名称验证

显式 migrate 无需业务 Functions 配置即可安装 0024_execution_display_names。Portal 获得执行编号后 PUT /me/executions/{execution_id}/display-name，处理原操作回执并读回确认后再设置提醒；不能把名称写入冻结 Envelope 或把模板名称当单次执行名称。

本机定向命令：go test -tags baseplatform ./internal/core ./cmd/core -run '^(TestExecutionDisplayNames|TestTaskNotificationExplicitMigrationCLI|TestPlatformExecution|TestOperationReceipt|TestBaseDelivery)' -count=1。PostgreSQL 专项为 TestExecutionDisplayNamesPostgres，在独立无网络 PostgreSQL 16.15 中验证名称、回执及并发；不发送真实消息，不连接公司数据库。

## A24 基础设备连接候选的本机验证

仅使用合成身份与隔离数据库。运行 `go test -tags baseplatform ./internal/core -run '^TestEmployeeDevice' -count=1`；默认为每用例独立SQLite，真实并发项明确跳过。需要PostgreSQL时，先确认专用本机postgres:16.15容器归属与缓存，不联网拉取；仅绑定127.0.0.1，数据库固定命名ops_a24_device_test。将无密码DSN放入OPS_A24_DEVICE_TEST_DSN；用例只接受此回环目标，每个用例新建ops_core_test_a24_前缀的独立合成库并在结束时关闭连接及清理自己创建的库，不复用A23/AF或公司库。执行同一命令覆盖并发兑换。工具链GOTOOLCHAIN=local、GOPROXY=off、GOSUMDB=off。

运行配置必须从受控来源提供，employee_device_bindings=true需独立0025及SIT授权。本机兼容回退测试使用同增量源码、flag=false、显式续HA后启动，证明保留元数据与回执、拒绝设备身份；不是原Core90/88的SIT回退通过。Portal与正式客户端完整连接由主控独立集成验收。
