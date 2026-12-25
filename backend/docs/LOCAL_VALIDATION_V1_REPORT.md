---
document_id: OPS-CORE-LOCAL-VALIDATION-V1-REPORT
title: "Core Go本地验证记录"
version: V1.0
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-09
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019 APPROVED；真实数据库/身份/运行契约独立"
---

# OPS_CORE_LOCAL_VALIDATION_V1

本记录只交付本地验证，不是正式候选或公司集成验收。唯一目标卡为 OPS_CORE_BACKEND_V1 Charter v5 的 L1-L6；历史静态任务不再作为本次禁测规则。最终 SOURCE_COMMIT、构建产物 SHA256、完整执行日志及远端回读保存在对应交付目录的 build-manifest.json/closeout.json，最终源码为本记录所在固定提交，不以工作区 HEAD 冒充未提交内容。

## 基线与授权

- Repository=srinnnn/ops-core；Branch=feature/ops-core-backend-go-v1。
- 开始时本地与远端均为956e7bebdecc38e90a3a4179a4eb4d87919602c4，工作区干净，无其他未提交修改；main实读为9e4392a5207a8333515fa953310f7e1d6d7448fd，已由既有merge纳入历史。本轮不修改或合并main。
- 文档中心 DOCUMENT_INDEX blob仍为 `e4af8b0aca043d2ea827c11a0aa4a2c47370593a` ；全文实读，当前DEVELOPMENT/GRANTED，RELEASE NOT_GRANTED。ADR-019保持Go公共核心、Python工具业务、Portal仅前端。
- software-delivery-control 1.6.3完整读取，固定MANIFEST身份及原包校验器通过；它只证明Skill包，不替代产品测试。
- 用户本次明确允许Go工具链、现有测试、静态检查、干净构建、临时OpenAPI对比、loopback和合成数据、必要修复。公司数据库/UAC/NAS/数仓/真实Worker/浏览器/B2、部署及正式候选始终未授权。

## M1 工具链和依赖

实际执行工具链为go1.27.3 windows/amd64；沿用已存在本地工具链，不下载、不升降级。go.mod最低线1.27.0和go.sum保持原字节。有效配置为GOTOOLCHAIN=local、GOPROXY=off、GOSUMDB=sum.golang.org、GOFLAGS=-mod=readonly、CGO_ENABLED=0、GOOS=windows、GOARCH=amd64；使用隔离命令环境，不修改系统网络/代理或Go持久配置。

go mod verify输出all modules verified；这检查缓存模块字节，不是漏洞/许可证审计。9项直接和22项间接依赖的选择依据仍按M0，不自动tidy、latest升级或改变框架。每次测试清空OPS_CORE_TEST_MYSQL_CONFIG与OPS_CORE_TEST_POSTGRESQL_CONFIG，只允许真实引擎矩阵按未配置跳过。

## M2 单元与合成测试

基线现有测试实际为44项PASS（含子测试）、2项SKIP。新增8个顶层测试后，工作源码全套为55项PASS（含子测试）、2项SKIP，未删除或降低既有断言。最终固定源码再次完整执行，逐条事件见final/go-test.jsonl；下表是测试与模块映射，不将测试数量解释为业务成功。

| 状态项 | 对应测试/实际覆盖 |
|---|---|
| EMPLOYEE_TEST | TestManagementPreopenIdempotencyAndLastAdmin、StrictValidationScopesAndRevision：预建默认非管理员、同键/异参、自提权拒绝、最后管理员、员工停用 |
| BRAND_TEST | BrandRestoreRequiresNewAuthorization、ApplicationCloseAndRoleChangesApply：停用、恢复epoch和重新授权、应用关闭 |
| PERMISSION_TEST | FourLevelsRoleUnionAndRevocation及管理负例：上级成员、角色/个人并集、撤销、越权、游标/版本；loopback跨品牌拒绝 |
| OIDC_SYNTHETIC_TEST | 既有TestOIDC*：合成TLS Provider、PKCE出现、nonce/issuer/unknown kid/JWT过期/身份绑定/CSRF、刷新失败不复用、退出与刷新竞争、内省inactive字段拒信、同源端点；新增强制原browser绑定重放、兑换失败后state持久消费、OAuthAttempt到期、错误audience/同kid错签名/RS512拒绝，含合法Token对照 |
| AUDIT_TEST | TestAuditing*：可信服务/actor/module、去重/异参、敏感summary拒绝、品牌停用与分类统计 |
| FILE_TEST | TestFiles*及TCP场景：受控引用、路径/限额、不可变版本、元数据/hash、跨品牌和撤权下载拒绝 |
| WAREHOUSE_SYNTHETIC_TEST | TestWarehouse*及TCP场景：Decimal字符串/NULL、批次去重、先持久ACCEPTED、故障后不重写、UNKNOWN原操作回读、无身份/权限拒绝 |
| ARM_SYNTHETIC_TEST | TestAutomation*、LateExecutionEvidenceRemainsDurable及TCP场景：注册/心跳/投递/领取/报告去重、员工归属、续租、错误fence/代次、同账号顺序阻断、到期UNKNOWN保锁、可信恢复与独立关闭、B2拒绝 |

两项SKIP准确对应TestRealDatabaseMatrix/mysql和postgres，原因是本轮显式禁用真实测试配置，不是数据库失败或兼容通过。现有Core覆盖率基线65.3%，补强后首次全套66.9%；最终Core和全包语句覆盖率分别由final/coverage.out及coverage-functions.txt记录。CLI两个包没有Go单元测试覆盖，另有构建、版本、健康/拒绝路径和OpenAPI生成运行证据，不能写成CLI单测全覆盖。

## M3 静态、配置、权限与失败记录

- go vet ./...、go mod verify分别保留输出及退出码；没有屏蔽失败项。
- 静态扫描跟踪的Go/JSON/Markdown/脚本及新增测试，检查明显私钥、长JWT及常见凭据签名；未发现命中。它不证明绝对无秘密或完成依赖安全审计。
- 两份示例同字段/顺序，仅driver和DSN格式不同；密码仅凭据引用，用户/库名占位，UAC issuer/回调等为空，本地目录相对CWD。Validate未实现专门的占位值识别，不将“缺OSVault通常先失败”写成占位值校验通过。目标OSVault容量/后端仍待确认。
- 静态源路由与OpenAPI清单为50路径、56方法/路径组合；普通业务入口通过Auth，公开认证端点有各自检查。数仓写协调器为直接注册handler，但writeWarehouse显式Authenticate并在事务内authorize/warehouseGrant，确保ACCEPTED先提交；TCP负例验证匿名401、无权限403且适配器写次数仍0。
- 首次覆盖率命令因PowerShell参数展开将输出文件误作包路径，命令整体退出失败；Core子包当时通过也不能将整次记PASS。保留baseline/go-test-invocation-error.jsonl，修正命令参数后44PASS/2SKIP。没有修改源码或断言来消除该失败。
- 首次静态路由规则将非Auth包装的数仓写handler列为需人工检查；保留review/static-audit-first-manual-finding.json。读完整调用链并增加网络401/403断言后确认它有显式鉴权；不是忽略告警或修改权限语义。

## M4 干净构建与OpenAPI

提交前已编译服务与OpenAPI工具；工作源码产物仅作预验证。最终交付必须从固定提交git archive解出的干净源码，以独立构建缓存、只读依赖和明确Windows/amd64/CGO=0构建cmd/core、cmd/openapi；服务通过-X main.sourceCommit注入最终SHA，--command version和go version -m读回来源。

生成器只写交付临时generated/openapi.json和同目录schema副本，分别与干净源码及仓库原文件做SHA256/字节比较。预验证比较一致；最终日志及哈希见build-manifest.json。仓库docs/openapi.json、两份冻结Envelope、go.mod/go.sum保持原字节；没有将产物提交Git，也未创建Release Candidate。

## M5 本地网络与进程

原管理/文件/数仓/ARM测试多为ResponseRecorder直接调用，不能当TCP证据。新增TestLocalLoopback*使用httptest.NewServer绑定loopback，禁用代理、拒绝跳转、有超时的真实HTTP client执行身份/品牌、multipart文件hash/下载/撤权、合成数仓去重/UNKNOWN、合成Worker租约/fence/账号阻断；仅fixture初始化沿用内存handler。OIDC使用独立合成TLS网络服务器和MemoryVault，不连接公司身份。

独立服务二进制只用专属SQLite test库和临时目录，显式初始化后启动loopback：live/ready为200，匿名me及伪造X-Synthetic-Identity为401，缺OIDC配置login为503 OIDC_CONFIGURATION_REQUIRED。通过对本任务唯一进程组发送正常控制信号，触发现有有界Shutdown并以0退出；若无法证明正常停止则本地运行不能记PASS。最终回执在final/binary-smoke/binary-smoke.json，记录PID、路径、状态及不再运行。

## 覆盖限制与未解决事项

1. 真实MySQL/PostgreSQL迁移、行锁并发、排序、时间精度及恢复未执行；SQLite单连接并发幂等和同账号顺序争用不证明真实引擎并发。
2. 合成Worker是HTTP身份/请求及本地策略，不是真实Worker进程、设备信任或生产租约；ARM状态不代表P1-P4业务最终成功。
3. OIDC覆盖仍非穷尽：尚未专门证明PKCE challenge与verifier的数学对应、全部iat/azp和密钥轮换组合；新增aud/signature/algorithm为verifier边界负例，非公司完整回调互操作验收。
4. Bootstrap、CleanupAuth、OSVault实际后端、部分数据集过滤/比较和异常分支等仍有未覆盖；逐函数覆盖率保留。未运行race检测，CGO=0当前环境不据此声明无数据竞争。
5. 公司UAC、生产数据库、NAS、真实数仓和Worker、真实浏览器/B2、公司BEE/网关、容量/备份恢复、Owner/Consumer确认均保持独立门禁。不验证真实业务提效或UI。

## 交付与停止

代码审查覆盖受影响测试、配置保护和API信任边界；本轮新增测试，不修改业务源码、模型、UAC设计或依赖。文档更新AGENTS、README、架构、API、数据库、开发、CHANGELOG、同一目标卡及本报告；M0选型结论保持。

最终机器记录分别输出CODE_REVIEW、GO_TEST、GO_VET、GO_MOD_VERIFY、LOCAL_BUILD、OPENAPI_CHECK及上表8项功能状态；所有PASS附命令、日志与源码绑定。MYSQL_INTEGRATION/POSTGRESQL_INTEGRATION/UAC_INTEGRATION/NAS_INTEGRATION/REAL_WAREHOUSE_INTEGRATION/REAL_WORKER_INTEGRATION=NOT_RUN。

RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN；RELEASE=NOT_AUTHORIZED。旧产物保留，不更新正式已验版指针。最终功能分支通过127.0.0.1:7897代理推送并回读SHA，完成后停止等待ChatGPT固定SHA独立审核，不进入任何真实集成。
