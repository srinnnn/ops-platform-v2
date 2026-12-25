---
document_id: OPS-CORE-BRAND-MANAGEMENT-V1
title: "Core 品牌主数据管理 V1"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020；ADR-006、009、010仍DRAFT"
---

# OPS_CORE_BRAND_MANAGEMENT_V1

CURRENT_PROJECT_STAGE=DEVELOPMENT；AUTHORIZATION_EVIDENCE=中央main 36c12d5067af2f6288642bb99a25ab9dc4f5daf9 DOCUMENT_INDEX登记及用户本任务品牌专项指令；ALLOWED_SCOPE=仅Core品牌主数据、本地合成验证、指定分支commit/push/Draft PR。RELEASE_AUTHORIZATION=NOT_GRANTED。

REPOSITORY=srinnnn/ops-core；BASE_SHA=c7b66613a6e4f736c87604bcbadbf480c7bff0c7（实时fetch）；PR7实际merged=true，merge_commit_sha与BASE相同。BRANCH=feature/ops-core-brand-management-v1；WORKTREE=D:/AI_DEV/worktrees/ops-core/brand-management-v1，新建时clean。未继承ELK分支。GIT_AUTOMATION_MODE=COMMIT_PUSH；AUTO_MERGE/RELEASE/DEPLOY=NO。

## 唯一目标与方案

通过现有 /api/core/v1/brands 管理真实品牌主数据，读取返回当前授权范围，写入只允许现有requireAdmin；沿用revision/幂等/事务/audit/错误Envelope，不实现第二套品牌表。Name列复用为展示名；新字段official_name、aliases、verification_status。唯一名称保留表只用于跨请求/节点冲突约束，不作为品牌主数据第二来源。

USER_ENTRY=Core REST；CALL_CHAIN=Auth→requireAdmin或mgBrandAccess→原事务/idem→Brand/BrandSearchClaim→audit→readback。STATE_OWNER=Core；SIDE_EFFECT_BOUNDARY=隔离SQLite/合成身份；PRODUCTION_ENTRY=既有Core API，真实公司环境未运行。

REUSE：models.go Brand.ID/Name/Status/Epoch/Revision、management.go现有四个品牌路由、requireAdmin/mgBrandAccess、saveRevision、idem、audit、OpenAPI AST生成器。EXTEND：品牌字段/列表搜索/POST/PATCH；新增详情GET与0003显式迁移。NEW_CODE_REQUIRED：brand_master.go统一名称保留/组合别名校验及候选JSON/Schema；已有代码无对应能力。

兼容：name与display_name对应同一Name列；保留status ACTIVE/INACTIVE，新增brand_status ENABLED/DISABLED。新旧写状态接受，冲突拒绝422；新建默认DISABLED，不自动授权。消费者：ops-portal直接管理消费；P1-P4只继续使用不透明brand_id和既有权限，不新增授权。Portal/P1-P4未修改也未作真实消费者联调。独立审核前契约为REVIEW，不伪造中央批准。

运行预算：沿用既有Go1.27.3/windows/amd64/CGO0、离线锁定缓存；候选26条，display/official/alias各最多200 rune，aliases最多50，HTTP沿原有界decode，list沿原mgPage（全量目录内存筛选，不宣称新keyset或高容量能力），limit1–100。生产容量/延迟未测。无新前端、部署、外部服务或依赖。

AGENT_MODE=MULTI_AGENT（Skill ref20明确要求独立子任务实际委派）；root负责API/模型/契约/整合；brand_candidates负责两候选文件与独立测试；brand_migration负责版本化迁移/测试，写入文件隔离。AGENT_EXECUTION_EVIDENCE=本聊天实际collaboration调用及对应文件/最终集成日志，不将各自通过相加。

## 验收锁定

| ID | Gate | 动作与期望 | 必备证据 |
|---|---|---|---|
| A1 | G1 | Skill固定身份、真实main/PR7/中央文档、并行范围隔离 | 原validator/162项Skill测试、Git与本记录 |
| A2 | G2 | 旧版候选和 Schema 各 26 条，独立 ID，排除未批准条目，不增加组合品牌 | TestBrandCandidates* |
| A3 | G2 | 字段、空值、归一化名称/别名唯一、组合精确映射、API/OpenAPI一致 | TestBrandMaster*与OpenAPI对比 |
| A4 | G3 | 普通/委托拒绝写，跨品牌隐藏/隔离，停用拒绝新授权，DB错误脱敏 | 权限负例及原管理回归 |
| A5 | G4 | 创建/详情/搜索/更新/停用、revision并发、审计完整、事务失败回滚 | Go全量与定向测试 |
| A6 | G5 | 显式迁移、历史保留、旧库冲突停止、固定SHA干净构建/hash | 迁移测试/固定源码日志 |
| A7 | G6 | API无UI，正常链与错误响应可用；无运营提效声明 | API组件验收、契约 |

DONE_WHEN=以上本地必备项通过，显式暂存完整diff与敏感扫描，固定SHA复验、push远端读回、独立Draft PR；等待ChatGPT独立审核，不授予正式候选。T1/T2/合成SQLite不是真实MySQL/PG或生产T4。真实运营效率、Portal联调、所有外部接入NOT_TESTED。无需另造运营工作流或UI。

## 并行现场与范围

原主目录feature/ops-core-elk-logging-v1 f7cd0c5，已提交/推送的ELK文件涉及app.go/core.go/main.go/go.mod及独立logging模块/文档；不纳入本分支。现有独立worktree m2 UAC、m3 MySQL、m4 PG、m5 HA、m6 files、m7 delegated-read、m8 acceptance 均从c7b6661起，本轮开始时没有这些分支相对main的提交。其未来未提交修改归属不能据此认定已确认，故本任务独立worktree，不对其他worktree写入。品牌迁移仅改品牌schema版本，复用原适配/锁，不重写HA或适配器。

## 运行与交付状态

LOCAL_BUILD=PENDING；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。首轮在新增迁移尚未集成时运行管理回归，因claims表未建立品牌POST返回503；不计通过，待整合复验。最终结果见外部固定SHA证据目录D:/AI_DEV/artifacts/ops-core/brand-management-v1，不自引用尚未生成的最终SHA。

NEXT_ACTION=完成本地整合验证后建立Draft PR，等待ChatGPT独立审核。现场保留worktree/证据/分支，不清理其他任务，不推进当前已验版本指针。

## 范围例外与验证增量

用户在本任务针对明确列出的必要例外回复“确认，授权这项最小修改”：仅ha.go严格识别0001→0002→0003并校验品牌新结构，添加回归测试。未授权其他HA修改。ha_process_test.go唯一改动是原品牌审计action断言同步BRAND_CREATED，原跨进程流程不改。OUT_OF_SCOPE_FILES_CHANGED=NONE（ha.go属于本次单独授权例外）。

工作源码全量回归/Go vet已通过；最终计数、modverify、固定commit复验/build/hash与远端SHA见外部artifact证据。本轮服务不常驻，本地合成SQLite测试结束关闭；RELEASE_CANDIDATE=NOT_CREATED，独立审核仍PENDING。清理计划只保留所有本轮与并行worktree/分支/证据，不删除、不更新CURRENT。

品牌复核增量：正式名称A→B解码到新指针，审计before保留A；aliases仅接受数组，显式null拒绝422，省略不变/默认[]。新增不同品牌并发争抢同一归一化名称/别名断言，仅一方成功，败者不遗留品牌/名称保留/创建审计。

## PR #9 R1/R2/R3 审核整改（2026-11-10）

本轮TASK_ID=OPS_CORE_BRAND_MANAGEMENT_V1_PR9_REMEDIATION；沿原唯一目标卡追加整改验收，不扩大功能。输入固定SHA=f43896eabf9c8afae7a150b165b10dd21521e623、原BASE=c7b66613a6e4f736c87604bcbadbf480c7bff0c7；实读PR9完整差异、最新main、分支/干净独立worktree，均一致。中央当前main仍36c12d5，DEVELOPMENT/GRANTED与未授权RELEASE不变；本任务用户明确授权R1请求上下文/必要入口、R2两个别名、R3实际唯一性校验与测试。GIT=COMMIT_PUSH，仅原分支/原Draft PR9，不merge/RC/deploy。

AGENT_MODE=MULTI_AGENT：root负责R1（app.go仅请求入口一行、core.go响应错误ID、brand_master审计上下文及新request_id文件/测试）；pr9_r2负责两候选文件/原候选测试/新增别名搜索测试；pr9_r3负责品牌Schema校验及新Schema负例。不同文件独立写入，真实协作调用/日志保留于本轮artifact目录。无其他worktree/模块写入。复用App HTTP入口、现有error/respond、同事务audit及GORM迁移metadata，NEW仅请求级ID封装/测试，未新增依赖。

| 增量验收 | Gate | 必须结果 | 证据 |
|---|---|---|---|
| R1 | G3/G4 | 每HTTP请求服务端一次生成，同步Header/错误Envelope/品牌审计；忽略客户端伪造；错误结构/事务不变 | TestRequestID*，修复前失败与修复后日志 |
| R2 | G2/G4 | 两项历史别名经确认后加入，保持其余数据及组合关系不变。缺少必填别名时校验失败，展示名和别名检索各自返回唯一原 ID。[原候选范围](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/backend/docs/BRAND_MANAGEMENT_V1.md#L74) | TestBrandCandidates*及别名搜索 |
| R3 | G2/G3/G5 | 实际key_hash为唯一单列主键；缺失/错误唯一、缺owner索引/品牌列/迁移拒绝；不自动DDL修复 | Schema故障负例与锁定三驱动源码核对 |
| V1 | G1/G4/G5 | 固定commit干净archive复验、全部Go/定向/schema测试、vet/modverify、Win/Linux CGO0构建、OpenAPI/Envelope/未授权文件字节、敏感扫描、原PR9更新 | 本轮artifact原始命令/退出码/源码hash |

DONE_WHEN=本地整改及上述验收完成，原分支提交/push/远端读回、原Draft PR9更新后停止；审核仍由ChatGPT独立进行。UI/运营提效不适用本次缺陷修复；无前端或外部真实操作，G6沿API失败反馈与原行为回归，不虚构效率结果。LOCAL_BUILD/RC/PRODUCTION/LIVE分别记录；真实MySQL/PostgreSQL仍NOT_RUN。

证据保存D:/AI_DEV/artifacts/ops-core/brand-management-v1-pr9-r1-r3，保留失败与最终固定SHA记录，不覆盖前轮证据。不自动清理、不更新CURRENT已验入口。下一步：等待ChatGPT对新固定SHA第二轮独立审核。
