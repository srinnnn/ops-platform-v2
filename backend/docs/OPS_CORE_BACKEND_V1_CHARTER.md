---
document_id: OPS-CORE-DOCS-OPS-CORE-BACKEND-V1-CHARTER-MD
title: "Core唯一目标卡及Go整改增量"
version: V0.2-GO
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-09
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019 APPROVED；ADR-004至ADR-014、ADR-018 DRAFT；双数据库正式门禁独立"
---

# OPS_CORE_BACKEND_V1 · Charter v5

PROJECT_STAGE=DEVELOPMENT；development_authorization=GRANTED；release_authorization=NOT_GRANTED。来源为本轮实读中心 main f8f9f9270d47e39f37822a31e59cf52a28a68cba 的 DOCUMENT_INDEX blob e4af8b0aca043d2ea827c11a0aa4a2c47370593a。用户于2026-11-09确认全部 Core 本地实现、测试、构建交付范围。真实 UAC、生产数据库、NAS、数仓、真实身份/租约、B2 独立门禁继续有效；不授权其他应用业务或生产动作。

LANGUAGE=Go，依据 APPROVED ADR-019；P1-P4=Python；Portal=统一前端。具体工程选择记录在 [M0](M0_GO_TECH_SELECTION.md)，其 REVIEW 不冒充公司运行环境批准。

REPOSITORY=srinnnn/ops-core；BRANCH=feature/ops-core-backend-go-v1；INITIAL_LOCAL_AND_REMOTE=0f98537d8e748108fc6a23444c1b0315266f5ad0；SYNC_MAIN=9e4392a5207a8333515fa953310f7e1d6d7448fd；SYNC_MERGE=0dcde683800b6b57e9d8a55fa83abe06ee9bde9a。工作区开始时干净；主分支与功能分支各1个独有提交。安全 merge 保留现有 Go 实现与 main ADR-019 决策，不 rebase/force push。

## 历史任务 OPS_CORE_GO_BACKEND_REFINEMENT_V1

GOAL=工程代码、配置、文档和 Git 状态与最新架构/授权一致，交给 ChatGPT 固定 SHA 完整 Diff 复审。MAINLINE=读取基线→安全同步main→静态整改→逐文件审查/提交→代理推送/读回→停止。

IN_SCOPE=现有 Go 代码静态审查、必要注释、同结构数据库模板、相对目录、UAC 待配置边界、Go/依赖技术记录、当前阶段和全部指定文档。REUSE=完整现有Go实现、GORM方言、成熟OIDC/JWT库、冻结Envelope；EXTEND=配置与文档；NEW_CODE_REQUIRED=NO_NEW_RUNTIME_BEHAVIOR。

OUT_OF_SCOPE=任何测试/构建/下载/安装、数据库连接或迁移、API/OIDC smoke、真实 UAC、服务启动、Docker、部署、生产、正式候选、PR合并、测试实例准备、其他应用代码、数据库业务语义变更。历史0f98537测试和构建只作为历史，不能替代本轮未执行项。

SIDE_EFFECT_AUTHORIZATION=仅ops-core原功能分支merge/逐文件commit/push，代理127.0.0.1:7897；不改main、不强推、不合并PR。GIT_AUTOMATION_MODE=COMMIT_PUSH。

| ID | Gate | 本轮必需结果与静态证据 |
|---|---|---|
| R1 | G1 | 仓库/remote/分支/dirty/远端SHA关系、中心阶段与授权原文实读 |
| R2 | G2 | ADR-019、Go最低版本/patch依据、直接/间接依赖用途及锁策略记录，不升降/下载 |
| R3 | G3 | 密码仅OS凭据引用、无真实UAC地址/账号、相对目录明确、无生产或真实身份操作 |
| R4 | G4 | 数据库初始化/模型/索引/幂等/事务/行锁/时间/Decimal/NULL/错误映射静态说明，真实兼容不宣称通过 |
| R5 | G5 | 保留历史同步main、完整Diff及敏感审查、逐文件暂存提交、代理推送和本地/远端SHA一致；无构建或候选 |
| R6 | G6 | 所有指定文档状态一致、逐问题前后差异与未决项、固定SHA待ChatGPT复审；推送后停止 |

DONE_WHEN=R1-R6静态整改完成并提交推送，不要求也不允许用测试“通过”收口。CODE_REVIEW/CONFIG_REVIEW/DOCUMENT_REVIEW=静态检查完成后COMPLETED，不等于最终独立审核通过。TEST_EXECUTION/MYSQL_INTEGRATION/POSTGRESQL_INTEGRATION/UAC_INTEGRATION=NOT_RUN；RELEASE=NOT_AUTHORIZED。

AGENT_MODE=MULTI_AGENT；root负责安全merge、授权/架构/API/开发/目标卡/收尾和Git；automation独占两配置及DATABASE静态边界；uac独占M0技术栈/依赖文档。共享Go代码只有root改注释。实际工具任务名为/root/automation与/root/uac，写入隔离；没有委派或执行测试，最终整合仅静态审查。

## 原完整后端验收保留

原A1-A8覆盖授权与复用、数据/幂等/精度、OIDC权限、模块HTTP与UNKNOWN恢复、固定源码构建、运营任务、真实MySQL、真实PostgreSQL。本轮没有重跑任何A项运行检查；旧Go证据绑定0f98537，不转记新SHA通过。真实数据库和公司接入仍需后续授权与独立证据。

以下保留原逐项定义，仅供原完整后端主线后续验收；它们不是本轮执行指令，涉及运行的项目本轮均 NOT_RUN。

| ID | Gate | 原必需结果与证据 |
|---|---|---|
| A1 | G1 | 当前授权、复用、Go写入边界与独立委派记录 |
| A2 | G2 | Go模型/迁移、幂等、精确数字、时间与冻结报文测试 |
| A3 | G3 | OIDC/CSRF/退出竞态、越权、秘密与生产模式拒绝 |
| A4 | G4 | 全模块正常/失败/UNKNOWN/可信恢复的HTTP测试 |
| A5 | G5 | 固定commit干净构建、二进制版本、迁移/HTTP smoke、SHA256 |
| A6 | G6 | API明确结果/安全恢复，不要求用户指挥内部工序；前端UI N/A，真实运营提效NOT_TESTED |
| A7 | G2 | MySQL真实隔离矩阵；无实例NOT_TESTED |
| A8 | G2 | PostgreSQL真实隔离矩阵；无实例NOT_TESTED |

SOURCE_OF_TRUTH=中心架构/ADR和阶段登记、Core自有库、秘密Vault、P1-P4各自业务结果。CALL_CHAIN=net/http→可信身份/权限→GORM单库事务/幂等→受控适配→回读；Core不跨库、不接管业务生命周期。

LOCAL_BUILD=NOT_RUN_FOR_REFINEMENT；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。UI和真实运营提效不属本轮；不编造节省步骤/时间。保留源码/旧产物/现场，不清理、不更新当前已验版。

NEXT_ACTION=整改提交推送后停止，等待ChatGPT对固定SHA完整Diff复审。只有后续明确授权才准备隔离MySQL/PostgreSQL实例。

## 当前任务 OPS_CORE_LOCAL_VALIDATION_V1

USER_AUTHORIZATION=用户本轮明确要求本地验证；BASE=956e7bebdecc38e90a3a4179a4eb4d87919602c4，本地/远端已实读一致、工作区开始时干净；REMOTE_MAIN=9e4392a5207a8333515fa953310f7e1d6d7448fd。只在原feature/ops-core-backend-go-v1工作，不合并main，不覆盖其他修改。

GOAL=取得固定SHA的编译、现有单元测试、Go静态检查、合成适配、临时OpenAPI比较及loopback运行证据，修复本轮确定缺陷，形成完整本地验证记录。REUSE=现有Go服务、测试fixtures、OIDC合成TLS provider、SQLite和模拟适配器；EXTEND=对真实loopback链路及明确覆盖缺口补充测试，不改业务语义或另建生产测试身份入口。

IN_SCOPE=M1工具链/锁文件/CGO/平台；M2现有测试及必要补强；M3vet/mod verify/敏感配置权限静态检查；M4固定提交干净构建服务与OpenAPI工具、哈希及临时产物比较；M5仅本机loopback与合成数据、正常停止。OUT_OF_SCOPE=真实MySQL/PostgreSQL/UAC/NAS/数仓/Agent/Worker/浏览器/B2、真实迁移、部署、正式候选及其他仓库修改。

| ID | Gate | 当前验收与最小证据 |
|---|---|---|
| L1 | G1 | 预期HEAD/remote/main/dirty/当前中心授权及Skill完整性真实核对 |
| L2 | G2 | 固定Go工具链/GOOS/GOARCH/CGO及只读锁依赖，mod verify、临时OpenAPI/冻结报文原字节对比 |
| L3 | G3 | 敏感/配置/数据库目标/API权限静态审查和OIDC/越权/错误目标合成负例，不使用真实凭据 |
| L4 | G4 | 现有测试按模块报告通过/失败/跳过、覆盖率和缺口；必要修复前后日志保全 |
| L5 | G5 | 固定提交git archive干净构建两入口，产物SHA256、loopback health及正常停止进程证据 |
| L6 | G6 | 合成身份、文件、数仓、ARM网络流程和恢复结果可读回；真实业务提效/UI不属本任务，不声称LIVE |

AGENT_MODE=单一集成执行者root统一运行Go命令、构建/临时产物与证据；automation独占local_validation_test.go补loopback场景，uac独占oidc_local_validation_test.go补安全断言，两者实际开发并分别只读审查覆盖边界；共享业务源码/Git仅root维护。不得把各自静态结论相加当最终测试PASS。

DONE_WHEN=L1-L6取得实际证据、必要修复完成、最终SHA固定并通过代理推送读回、无遗留本任务服务；否则记录具体缺口，不编造通过。真实引擎/公司接入全部NOT_RUN；RELEASE_CANDIDATE=NOT_CREATED，PRODUCTION_DEPLOYED/LIVE=NOT_RUN，RELEASE=NOT_AUTHORIZED。不更新正式当前已验版或擅自清理历史产物。

NEXT_ACTION=本地验证收尾后停止，等待ChatGPT对固定SHA独立审核，不进入真实数据库或公司UAC联调。
