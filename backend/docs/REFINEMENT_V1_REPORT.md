---
document_id: OPS-CORE-REFINEMENT-V1-REPORT
title: "Go后端工程整改静态交付记录"
version: V1.0
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-09
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019 APPROVED；数据库与外部契约门禁独立"
---

# OPS_CORE_GO_BACKEND_REFINEMENT_V1

本轮是代码/配置/文档和 Git 整改，不是测试或构建交付。固定源码以本记录所在提交为准；提交/推送后本地与远端完整 SHA 在会话交付报告及独立 Git 回执中读回。本记录不自授最终审核、候选或生产状态。

## 基线与同步

仓库 srinnnn/ops-core；分支 feature/ops-core-backend-go-v1；开始时本地与远端均为 `0f98537d8e748108fc6a23444c1b0315266f5ad0`，工作区干净。最新 main 为 `9e4392a5207a8333515fa953310f7e1d6d7448fd`，双方各一个独有提交。

使用保留双方历史的 merge，同步提交为 `0dcde683800b6b57e9d8a55fa83abe06ee9bde9a`。README、ARCHITECTURE、DEVELOPMENT 三处冲突保留 Go 实现内容并吸收 ADR-019 语言分层，不恢复 main 中过时的“无业务代码”结论。未 rebase/reset/force push，未写入或合并 main。

中心权威基线为 `f8f9f9270d47e39f37822a31e59cf52a28a68cba`；DOCUMENT_INDEX blob `e4af8b0aca043d2ea827c11a0aa4a2c47370593a`；ADR-019 blob `535e737349464061bd02d48cac590bd0183f3c5b`。已实读当前阶段/授权、APPROVED V1.1 及相关公共服务/消费者/ADR，未将 DRAFT 契约当批准。

## 逐问题修改前后

| 问题 | 修改前 | 修改后及边界 |
|---|---|---|
| 阶段与动作冲突 | AGENTS 同时保留当前 BASELINE/未授权/仅治理修复及末尾 DEVELOPMENT 补丁 | 重写为 DEVELOPMENT、development_authorization=GRANTED、release_authorization=NOT_GRANTED；旧治理限定退出当前指令，历史保留在 CHANGELOG/中心记录；本轮单独禁止测试等动作 |
| 技术分层 | 功能分支没有明确消费已批准 ADR-019，框架/版本理由散落 | main 安全合并；Core Go、P1-P4 Python、Portal 仅前端；M0 逐项说明 net/http/GORM/OIDC/驱动和锁策略，文档 REVIEW 不当作部署批准 |
| Go 版本 | go.mod 有 1.27.0，但最低线与补丁工具链含义未区分 | 保留最低线；官方清单和工具链规则给出来源；1.27.3 只作为已有补丁候选，公司支持待确认，不自动升级/降级 |
| 依赖 | MySQL 两层及间接项容易被误认为重复；SQLite 用途和构建图混淆 | 9 直接依赖都有用途；22 间接项静态来源逐项登记；不删改 go.mod/go.sum。SQLite 配置限 test，但仍由普通源码 import，不声称已从生产构建移除 |
| 本机路径 | 示例 storage_root 固定为开发机 D 盘 | 两示例改 ./var/core/files，明确按进程 CWD；增加 /var/ 忽略；源码仅注释说明，不改变现有解析行为 |
| 两库配置不一致 | MySQL 少 UAC 字段，PostgreSQL 独有环境示例 | 同字段/顺序；仅 database_driver 与 DSN 格式不同。用户名/库名/凭据引用均为显式占位，loopback 地址不证明存在获准实例 |
| UAC 环境假设 | PostgreSQL 配置带公司 SIT Issuer 和示例回调 | Issuer、公开入口、回调和退出 URI 留空，Client ID 和 secret_ref 占位；IT 注册和正式契约提供后才可填充，本轮不连接 |
| 双数据库过度概括 | 文档将应用 UTC 微秒、ORM/唯一约束描述为统一数据库语义 | 分开记录时间列精度、字符串/排序、JSON文本、Decimal/NULL、行锁/隔离、原子唯一约束与真实待验项，不改业务分支或模型 |
| 迁移与错误 | 初始 ledger no-op 被简写成完整版本控制；冲突映射范围不清楚 | 说明未知非空拒绝的准确条件、已知ledger不校验额外schema、MySQL部分DDL和并发迁移恢复缺口；显式APIError与普通数据库503分开，不擅自改语义 |
| 状态与历史证据 | 旧构建/测试叙述容易被当本轮结论 | 本轮所有运行执行明确NOT_RUN；旧证据只绑定0f98537，不重标新SHA通过，不创建候选 |

## 修改文件清单

| 文件 | 实际修改 |
|---|---|
| .gitignore | 排除示例相对本地目录 /var/ |
| AGENTS.md | 清理过时当前状态，修订授权、ADR 与本轮停止约束 |
| README.md | Go工程入口、配置/路径/外部门禁、未执行状态与文档导航 |
| config/mysql.example.json | 统一模板字段、占位身份/秘密引用与相对目录 |
| config/postgres.example.json | 同结构模板，移除未经批准的公司Issuer/回调假设 |
| docs/ARCHITECTURE.md | ADR-019、当前Go链路、数据库适配和外部边界 |
| docs/API_CONTRACT.md | 保持HTTP契约，补UAC配置边界、数据库错误说明及NOT_RUN |
| docs/DATABASE.md | 模型/索引/锁/类型/初始化/迁移和真实引擎缺口静态记录 |
| docs/DEVELOPMENT.md | 本轮禁执行规则、可移植配置和Git停止点 |
| docs/CHANGELOG.md | 追加实际整改内容和未执行状态，保留历史 |
| docs/OPS_CORE_BACKEND_V1_CHARTER.md | 同一目标卡v4，R1-R6静态整改验收及原A项历史边界 |
| docs/M0_GO_TECH_SELECTION.md | 新增Go版本、直接/间接依赖、OIDC及OSVault选择依据与未决项 |
| docs/REFINEMENT_V1_REPORT.md | 本逐问题前后差异、范围、文件和状态交付记录 |
| internal/core/app.go | 仅增加单Dialector边界和显式迁移入口注释 |
| internal/core/core.go | 仅增加StorageRoot的CWD/本地目录语义注释 |

保留所有业务处理、数据模型、唯一约束、事务/幂等/租约实现。未修改 go.mod、go.sum、测试源码、OpenAPI 或冻结 Envelope；没有新框架、自动化测试、CI、服务或运行环境配置。

## 双数据库与UAC边界

同一业务代码在 OpenDB 选择 MySQL/PostgreSQL GORM Dialector，凭据通过 OSVault 引用注入。每实例只有一种引擎；无双写/自动切换。方言差异集中在初始化和迁移边界。SQLite 仅显式 test 配置。服务启动不迁移；显式初始迁移只接受专属空库，已有识别的初始 ledger 为 no-op；这不是完整数据库身份验证。

保留成熟 OIDC/JWT 验证库，不自写密码学。示例没有实际 Issuer、已注册 Client 或回调，UAC 仍待 IT 正式契约。生产数据库连接与迁移未授权，NAS、真实数仓、真实服务/Agent/Worker 身份和租约、B2 及 Owner/Consumer 确认继续独立门禁。

## 未解决事项（记录，不在本轮执行）

1. 公司 Go/BEE 构建版本、目标 OS/CPU、TLS/网关、托管和秘密后端尚未确认；M0工程选择仍待评审。
2. 真实 MySQL/PostgreSQL 存储时间精度、排序、隔离/锁、死锁/唯一冲突、提交结果不明与错误映射仍缺各自证据；本轮未改这些语义。
3. 初始迁移的源码/schema身份、未知版本处理、并发迁移和部分DDL恢复待数据库契约评审；当前ledger存在即no-op，不能承诺自动安全升级。
4. 配置解码当前忽略未知JSON键；本轮不扩大到解码行为变更，拼写问题仍需配置静态核对。后续若收紧须显式评审兼容性。
5. Windows go-keyring 单值2560字节限制与实际UAC多Token JSON容量、Linux D-Bus Secret Service 在服务账号下的可用性待正式契约及环境验证。
6. 仅静态确认依赖用途和声明来源；完整构建图、最低版本兼容、安全/许可与真实运行未验证，不声称不存在漏洞或不必要传递包。
7. 真实UAC、NAS、数仓、身份/租约、B2准入及消费者完整确认仍未完成；不得开始生产连接、部署或LIVE。

## 本轮执行状态与停止点

```text
CODE_REVIEW = COMPLETED (STATIC_ONLY)
CONFIG_REVIEW = COMPLETED (STATIC_ONLY)
DOCUMENT_REVIEW = COMPLETED (STATIC_ONLY)
TEST_EXECUTION = NOT_RUN
MYSQL_INTEGRATION = NOT_RUN
POSTGRESQL_INTEGRATION = NOT_RUN
UAC_INTEGRATION = NOT_RUN
LOCAL_BUILD = NOT_RUN
RELEASE_CANDIDATE = NOT_CREATED
PRODUCTION_DEPLOYED = NOT_RUN
LIVE = NOT_RUN
RELEASE = NOT_AUTHORIZED
FINAL_CHATGPT_REVIEW = PENDING
```

仅进行阅读、文本/清单静态核对及完整 Diff 审查；未执行 go test/vet/build/mod download、依赖安装、数据库连接/迁移、SQLite、UAC/OIDC、API smoke、服务启动、Docker 或部署。历史产物、现场和恢复材料保留，不修改当前已验版指针，不自动清理。

通过代理127.0.0.1:7897推送原功能分支并回读SHA后立即停止。唯一下一步是等待ChatGPT对该固定SHA的完整Diff复审；不得自行准备MySQL/PostgreSQL实例或开始任何测试。
