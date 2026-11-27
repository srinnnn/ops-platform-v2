---
document_id: OPS-P2-IMAGE-DOCS-CHANGELOG-MD
title: "变更记录"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-09
maintainer: "待用户指定（角色：ops-p2-image 文档维护负责人）"
applications: "ops-p2-image"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 变更记录

## 2026-11-05 · V1.0 文档基线
新增 AGENTS、README、应用技术文档和 .gitignore。无业务代码、数据库变更或部署。验证记录见初始化交付报告。

## 2026-11-05 · OPS_PLATFORM_GOVERNANCE_REMEDIATION_V1（待 PR 审核）
补齐全局 AGENTS 完整正文的八步必读链、Private 读取失败阻断和阶段/授权核对；同步 README。无业务代码、无部署、无项目阶段提升，文档仍为 DRAFT。

## 2026-11-09 · OPS_PLATFORM_GOVERNANCE_ALIGNMENT_V2（PR #1 待复审）
修正 AGENTS、README 和应用架构文档的当前权威链接为文档中心 main 上的 V1.1；同步 BASELINE / CONFIRMED_BY_USER，DEVELOPMENT 与 RELEASE 均 NOT_GRANTED。保留八步实读链、Skill 固定包门禁与证据授权；静态检查不等于业务运行验证。验证范围为权威链接、阶段与阅读链、完整/增量 diff、空白和敏感信息检查，实际结果见本轮交付报告。仅治理文档，不修改 PR #2、文档中心、业务代码或项目阶段；无业务运行测试、部署或合并。

本轮实际验证：统一文档静态检查 686 项 PASS，包含六仓历史问题复现、V1.1 main 目标/锚点实读核对、阶段/授权一致性、八步链、修改范围与敏感特征检查；增量及完整 PR diff 的 git diff --check 均 PASS。业务 T1-T4 运行测试未执行，部署/LIVE 未开始；此结果不代表最终 ChatGPT 复审通过。

## 2026-11-06 · OPS_PLATFORM_V1_1_FULL_ARCHITECTURE_ALIGNMENT（文档候选）

同步 V1.1 当前设计引用与文档中心候选阅读链，记录所有代码未开发、阶段未确认和协议未冻结；补充本模块职责、Runtime 及后续验收边界。未复制 Skill/总体架构，未开发业务、修改 ADR、连接数据库或部署。

DOCS_NO_CHANGE：docs/DATABASE.md 无表、迁移、结构或归属变化，保持原数据库规划与 STANDARD_API_ONLY 边界。Commit/Push/远端 SHA 由主 agent 最终收尾报告绑定。T1/T2/T3/T4=NOT_TESTED。

实际验证：git diff --check PASS；Python 标准库静态检查 PASS（7 份 Markdown 元数据、32 个本地或映射到本地文档中心候选的链接/锚点、仅 6 份授权 Markdown 变更）；敏感内容特征扫描无命中。链接验证未发起远端 HTTP 请求，不代表候选已在远端生效；未运行业务测试或真实平台验证。

## 2026-11-06 · BASELINE 与协议方向澄清补充

用户明确当前阶段为 BASELINE：先评审并冻结契约，再决定开发范围；仍无 DEVELOPMENT 或发布授权。统一执行协议采用 V1.1 正文 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER + payload_ref，详细 schema 仍待细化、评审和冻结。已同步当前状态描述，保留上方历史任务记录；未冻结 schema、开发业务或部署。实际检查：git diff --check PASS；7 份 Markdown 元数据、32 个本地/候选映射链接锚点、仅 6 份授权 Markdown 变更、敏感特征扫描均通过。产品 T1/T2/T3/T4 仍 NOT_TESTED。

## 2026-11-06 · Envelope 有限冻结状态同步

用户明确批准已审核的 1.1-draft.1 Envelope 结构有限冻结：ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN；AUTH/LEASE/DATABASE/B2_SECURITY=PENDING；CONSUMER_CONFIRMATION=PENDING。当前仍 BASELINE，岗位已指定但实名 OWNER_UNCONFIRMED；未代签 Consumer，未扩大到完整运行契约或 ARM 新 API。仅同步中央记录链接与本应用当前状态，原协议文档及冻结证据未改写，历史记录保留；未开发、部署或发布。实际检查：git diff --check PASS；7 份 Markdown 元数据、40 个本地/候选映射链接锚点、仅 6 份授权 Markdown 变更及敏感特征检查均通过。产品 T1/T2/T3/T4 仍 NOT_TESTED。

## 2026-11-09 · OPS_PLATFORM_V11_PR2_REBASE_ALIGNMENT（PR #2 待独立复审）

PR #1 已合并。本轮将原治理基线之后的 3 个 V1.1 独有提交 rebase 到最新 main，逐块解决阅读链、日期、阶段及变更记录冲突；保留 main 的治理规则及历史记录，未重复重放治理提交。文档中心 PR #3 已合并，当前引用改为其 main 的 V1.1 权威设计基线；本应用 PR #2 仍未合并。保留三执行目标、payload_ref、Envelope 有限结构冻结及剩余运行门禁，不改变业务/API 实现或消费者批准状态。

验证范围：完整 main→HEAD 文档 Diff、元数据、文档链接/锚点、main 治理规则保留、变更范围、敏感特征及 git diff --check；本轮静态检查结果见交付报告。历史日志中的阶段待确认、候选分支和未冻结描述仅记录当时状态，当前以本文档后续记录及文档中心 main 为准。docs/DATABASE.md 无结构或归属变化，DOCS_NO_CHANGE。产品 T1/T2/T3/T4=NOT_TESTED；LOCAL_BUILD=NOT_STARTED；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。当前仍 BASELINE，无 DEVELOPMENT/RELEASE 授权。

## 2026-11-10 · 现有后端源码导入（待审核）

用户授权将下载目录中的“03-提交到ops-p2-image_后端及接口文档”提交到本仓库。原样导入 backend/、[来源接口文档](接口文档.md) 和根目录“仓库导入说明.md”，共 70 个文件。现有“业务实现 NOT_STARTED”描述指平台适配实现；仓库现已包含用于评审的外部源码，尚未验证符合平台架构、权限、数据库边界或多来源契约。

源码入口：backend/image_naming_ui/server.py；依赖：backend/requirements.txt。来源包缺少前端 dist 资源，运行依赖、路径、模型及 DAM 凭据须另行配置。来源接口说明不替代平台 API 契约或中央冻结记录。保留既有设计和历史文档，本次未创建数据库或连接外部服务。

已核对文档中心 main 当前阶段登记为 DEVELOPMENT，既有开发授权限定 Core；本次 P2 授权仅为用户指定的文件提交，不扩大到业务开发或部署。此任务为来源留档，未修改或运行来源业务代码，不代表平台适配完成或上线批准。

验证：70 个来源文件 SHA256 对比一致；常见凭据字段已检查，示例配置使用占位值；git diff --check 发现来源代码两处文件末尾空行（brand_image_import.py、collage_export.py），为保留原文件未改动；忽略 blank-at-eof 后其余空白检查通过。未执行业务测试，T1/T2/T3/T4=NOT_TESTED，部署/LIVE=NOT_RUN。


## 2026-11-10 · 本地交付修复（待审核，覆盖前次导入的未修复说明）

用户授权补齐运行、鉴权和装配问题，并明确允许本次跳过缺失的 software-delivery-control 1.6.3；长期治理规则保持。PUT 已增加会话、角色、品牌授权及同源校验；账号按明确品牌授权访问，撤销立即生效，品牌列表过滤授权，跨品牌管理要求完整授权。旧共享管理绕过已停用。修复浏览器 favicon 重置登录 CSRF、缺少货盘时返回错误等首次启动问题。

已补齐双仓前端装配（静态依赖检查及 SHA256 清单）、强制登录的本地启动入口、最小 Web 依赖和部署说明；Docker 构建检查装配产物，默认仅发布回环端口，旧 SSO 网络改为显式可选。见[运行与交付说明](../backend/deployment/LOCAL_DELIVERY.md)及[验证记录](DELIVERY_VALIDATION.md)。

当前可交付范围是独立工作台本地运行与测试，不等于已完成统一门户/Core UAC、ops_p2_db 迁移或真实 DAM/模型验收。SQLite 仍为独立本地适配器，未连接跨应用业务库；未更改中央冻结契约或虚构平台批准。历史 NOT_STARTED 和缺口记录保留为当时状态，本节为此次修复的当前描述。未合并 main、未部署，生产发布未授权。

### P2 工作台 Core 接入

新增可选的 Core 会话校验及单品牌成员授权。单元测试覆盖授权通过、拒绝和依赖故障。真实 Core 和门户浏览器联调待验证。

使用 Core e465139 源码构建的回环测试服务验证 P2 会话、CSRF、动作拒绝、撤权与 Core 不可用。修复工作台旧来源校验拒绝已配置 HTTPS 门户 origin 的问题。检索验证至业务参数校验，未访问真实 DAM。
