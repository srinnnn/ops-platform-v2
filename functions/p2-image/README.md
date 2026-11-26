---
document_id: OPS-P2-IMAGE-README-MD
title: "ops-p2-image"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-09
maintainer: "待用户指定（角色：ops-p2-image 文档维护负责人）"
applications: "ops-p2-image"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# ops-p2-image

职责：DAM 对接、素材检索、覆盖检测、多来源查询。

当前状态：仅初始化文档基线；业务实现 NOT_STARTED；BEE_DEPLOYMENT = NOT_STARTED。

文档中心：[ops-platform-docs](https://github.com/srinnnn/ops-platform-docs)，当前批准的架构设计基线 V1.1。

## 对应文档
- [02_BUSINESS/P2_IMAGE.md](https://github.com/srinnnn/ops-platform-docs/blob/main/02_BUSINESS/P2_IMAGE.md)

## 开发前必读
本仓库 [AGENTS.md](AGENTS.md) → [全局 AGENTS 完整正文](https://github.com/srinnnn/ops-platform-docs/blob/main/AGENTS.md) → [DOCUMENT_INDEX](https://github.com/srinnnn/ops-platform-docs/blob/main/00_MASTER/DOCUMENT_INDEX.md) → [PLATFORM_OVERVIEW](https://github.com/srinnnn/ops-platform-docs/blob/main/00_MASTER/PLATFORM_OVERVIEW.md) → [V1.1 正式架构规划](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/architecture/电商运营业务中台开发规划_V1.1.md) → 对应业务文档 → [相关 ADR](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR_INDEX.md) → [本应用技术文档](docs/ARCHITECTURE.md)。

Private 文档中心或任何必读文件无法实际读取时暂停依赖该文档的任务，标记 BLOCKED_DOCUMENT_CENTER_UNAVAILABLE 并申请资料；不得猜测。通过 GitHub 正常仓库权限访问，不保存 Token。

## 本地资料
[API 契约](docs/API_CONTRACT.md) · [数据库](docs/DATABASE.md) · [开发流程](docs/DEVELOPMENT.md) · [变更记录](docs/CHANGELOG.md)

## 阶段与授权
任务开始前按本仓库 AGENTS 核对 [项目阶段与授权登记](https://github.com/srinnnn/ops-platform-docs/blob/main/00_MASTER/DOCUMENT_INDEX.md#项目阶段与授权登记)。当前 current_project_stage=BASELINE、stage_confirmation=CONFIRMED_BY_USER（用户 2026-11-06 确认），development_authorization=NOT_GRANTED、release_authorization=NOT_GRANTED。本轮仅治理修复；文档更新或 PR 合并不自动提升阶段，不允许因此开始业务开发。业务实现及 BEE_DEPLOYMENT 仍为 NOT_STARTED。

## V1.1 适配状态

用户确认本项目所有代码未开发。当前只准备文档和契约候选，不存在已运行服务或已验证执行端。P2 独立拥有素材检索、批次和查询结果的业务生命周期。DAM、云盘 A、云盘 B 必须分别查询并保留各来源覆盖状态；一处命中不能跳过其他来源。按来源配置限速、分批、退避和断点续查，不把每日吞吐规划当实测承诺。适合服务器的批次/处理工作可在获准 B1 执行；需要登录态的来源只走获准 Runtime，不复制认证信息。

[统一协议草案](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_EXECUTION_PROTOCOL.md) · [Runtime A/B 契约](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_RUNTIME_CONTRACT.md) · [全局差距/阻塞](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/alignment/V1_1_GAP_AND_RISK_REGISTER.md)。用户已确认采用 V1.1 正文三枚举 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER 与 payload_ref；协议 1.1-draft.1 Envelope 结构已获用户有限批准：ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN，不能作为完整运行接口已冻结。

LOCAL_BUILD=NOT_STARTED；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED=NOT_RUN；LIVE=NOT_RUN。

有限冻结与剩余门禁以 [中央冻结记录](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/ENVELOPE_FREEZE_RECORD.md) 和 [本应用契约状态](docs/API_CONTRACT.md) 为准；AUTH/LEASE/DATABASE/B2_SECURITY=PENDING，OWNER_UNCONFIRMED，CONSUMER_CONFIRMATION=PENDING。

## 2026-11-10 · 现有后端源码导入（待审核）

用户授权将下载目录中的“03-提交到ops-p2-image_后端及接口文档”提交到本仓库。原样导入 backend/、[来源接口文档](docs/接口文档.md) 和根目录“仓库导入说明.md”，共 70 个文件。现有“业务实现 NOT_STARTED”描述指平台适配实现；仓库现已包含用于评审的外部源码，尚未验证符合平台架构、权限、数据库边界或多来源契约。

源码入口：backend/image_naming_ui/server.py；依赖：backend/requirements.txt。来源包缺少前端 dist 资源，运行依赖、路径、模型及 DAM 凭据须另行配置。来源接口说明不替代平台 API 契约或中央冻结记录。保留既有设计和历史文档，本次未创建数据库或连接外部服务。

已核对文档中心 main 当前阶段登记为 DEVELOPMENT，既有开发授权限定 Core；本次 P2 授权仅为用户指定的文件提交，不扩大到业务开发或部署。此任务为来源留档，未修改或运行来源业务代码，不代表平台适配完成或上线批准。

验证：70 个来源文件 SHA256 对比一致；常见凭据字段已检查，示例配置使用占位值；git diff --check 发现来源代码两处文件末尾空行（brand_image_import.py、collage_export.py），为保留原文件未改动；忽略 blank-at-eof 后其余空白检查通过。未执行业务测试，T1/T2/T3/T4=NOT_TESTED，部署/LIVE=NOT_RUN。


## 2026-11-10 · 本地交付修复（待审核，覆盖前次导入的未修复说明）

用户授权补齐运行、鉴权和装配问题，并明确允许本次跳过缺失的 software-delivery-control 1.6.3；长期治理规则保持。PUT 已增加会话、角色、品牌授权及同源校验；账号按明确品牌授权访问，撤销立即生效，品牌列表过滤授权，跨品牌管理要求完整授权。旧共享管理绕过已停用。修复浏览器 favicon 重置登录 CSRF、缺少货盘时返回错误等首次启动问题。

已补齐双仓前端装配（静态依赖检查及 SHA256 清单）、强制登录的本地启动入口、最小 Web 依赖和部署说明；Docker 构建检查装配产物，默认仅发布回环端口，旧 SSO 网络改为显式可选。见[运行与交付说明](backend/deployment/LOCAL_DELIVERY.md)及[验证记录](docs/DELIVERY_VALIDATION.md)。

当前可交付范围是独立工作台本地运行与测试，不等于已完成统一门户/Core UAC、ops_p2_db 迁移或真实 DAM/模型验收。SQLite 仍为独立本地适配器，未连接跨应用业务库；未更改中央冻结契约或虚构平台批准。历史 NOT_STARTED 和缺口记录保留为当时状态，本节为此次修复的当前描述。未合并 main、未部署，生产发布未授权。

P2 可配置为通过 Core 校验工作台会话和品牌权限。见 [Core 接入配置](backend/deployment/CORE_ACCESS.md)。
