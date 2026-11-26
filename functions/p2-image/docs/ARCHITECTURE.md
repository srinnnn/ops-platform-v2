---
document_id: OPS-P2-IMAGE-DOCS-ARCHITECTURE-MD
title: "应用架构与职责"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-09
maintainer: "待用户指定（角色：ops-p2-image 文档维护负责人）"
applications: "ops-p2-image"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 应用架构与职责

本应用职责：DAM 对接、素材检索、覆盖检测、多来源查询。

数据库：`ops_p2_db`。数据库名称来自正式规划第 2 节。

总体架构仅链接：[当前 APPROVED 的 V1.1 设计基线](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/architecture/电商运营业务中台开发规划_V1.1.md)，对应设计见 [业务/公共服务文档](https://github.com/srinnnn/ops-platform-docs/blob/main/02_BUSINESS/P2_IMAGE.md)。

当前仓库无业务实现、无运行入口、无服务拓扑或已验证依赖。应用间只通过标准 API；后端不访问他库，前端不直连数据库。

用户已明确所有代码尚未开发，无本项目上线基线可恢复；技术栈、API 地址和运行参数须实现前确认，不在本轮虚构。

## V1.1 职责与执行边界

P2 独立拥有素材检索、批次和查询结果的业务生命周期。DAM、云盘 A、云盘 B 必须分别查询并保留各来源覆盖状态；一处命中不能跳过其他来源。按来源配置限速、分批、退避和断点续查，不把每日吞吐规划当实测承诺。适合服务器的批次/处理工作可在获准 B1 执行；需要登录态的来源只走获准 Runtime，不复制认证信息。

执行资源/投递/租约/心跳/执行审计归 ops-core，业务最终成功由本模块验证；执行成功不等于业务成功。本仓只消费 [Runtime 契约草案](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_RUNTIME_CONTRACT.md)，不复制公共设计。B2 真实环境、安全和平台规则批准保持独立门禁。当前阶段已确认为 BASELINE；协议方向采用 V1.1 正文三枚举 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER 与 payload_ref，1.1-draft.1 Envelope 结构已获用户有限批准（FROZEN_AFTER_APPROVAL），完整运行契约仍 NOT_FROZEN；AUTH/LEASE/DATABASE/B2_SECURITY 与消费者确认保持 PENDING。实际负责人 OWNER_UNCONFIRMED，业务实现与真实集成尚未开始；未获 DEVELOPMENT 或发布授权。


## 技术语言分层（ADR-019）

本业务模块的后端工具服务统一采用 Python。具体 Python 运行版本、Web 框架和依赖由本模块实施目标卡确定，本 ADR 不强制 FastAPI 或统一框架。模块继续独立管理自身业务规则、任务生命周期、业务数据和数据库；通过版本化标准 API 使用 ops-core 的公共能力，不跨库访问。ops-core 唯一公共平台后端采用 Go；ops-portal 仅为统一前端，不新增 Portal 后端。详见 [ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/main/05_DECISIONS/ADR/ADR-019.md)。

## 2026-11-10 · 现有后端源码导入（待审核）

用户授权将下载目录中的“03-提交到ops-p2-image_后端及接口文档”提交到本仓库。原样导入 backend/、[来源接口文档](接口文档.md) 和根目录“仓库导入说明.md”，共 70 个文件。现有“业务实现 NOT_STARTED”描述指平台适配实现；仓库现已包含用于评审的外部源码，尚未验证符合平台架构、权限、数据库边界或多来源契约。

源码入口：backend/image_naming_ui/server.py；依赖：backend/requirements.txt。来源包缺少前端 dist 资源，运行依赖、路径、模型及 DAM 凭据须另行配置。来源接口说明不替代平台 API 契约或中央冻结记录。保留既有设计和历史文档，本次未创建数据库或连接外部服务。

已核对文档中心 main 当前阶段登记为 DEVELOPMENT，既有开发授权限定 Core；本次 P2 授权仅为用户指定的文件提交，不扩大到业务开发或部署。此任务为来源留档，未修改或运行来源业务代码，不代表平台适配完成或上线批准。

验证：70 个来源文件 SHA256 对比一致；常见凭据字段已检查，示例配置使用占位值；git diff --check 发现来源代码两处文件末尾空行（brand_image_import.py、collage_export.py），为保留原文件未改动；忽略 blank-at-eof 后其余空白检查通过。未执行业务测试，T1/T2/T3/T4=NOT_TESTED，部署/LIVE=NOT_RUN。


## 2026-11-10 · 本地交付修复（待审核，覆盖前次导入的未修复说明）

用户授权补齐运行、鉴权和装配问题，并明确允许本次跳过缺失的 software-delivery-control 1.6.3；长期治理规则保持。PUT 已增加会话、角色、品牌授权及同源校验；账号按明确品牌授权访问，撤销立即生效，品牌列表过滤授权，跨品牌管理要求完整授权。旧共享管理绕过已停用。修复浏览器 favicon 重置登录 CSRF、缺少货盘时返回错误等首次启动问题。

已补齐双仓前端装配（静态依赖检查及 SHA256 清单）、强制登录的本地启动入口、最小 Web 依赖和部署说明；Docker 构建检查装配产物，默认仅发布回环端口，旧 SSO 网络改为显式可选。见[运行与交付说明](../backend/deployment/LOCAL_DELIVERY.md)及[验证记录](DELIVERY_VALIDATION.md)。

当前可交付范围是独立工作台本地运行与测试，不等于已完成统一门户/Core UAC、ops_p2_db 迁移或真实 DAM/模型验收。SQLite 仍为独立本地适配器，未连接跨应用业务库；未更改中央冻结契约或虚构平台批准。历史 NOT_STARTED 和缺口记录保留为当时状态，本节为此次修复的当前描述。未合并 main、未部署，生产发布未授权。

### 工作台 Core 接入

可选 Core 模式通过 Core HTTP API 校验员工身份、品牌、P2 应用和动作。品牌业务数据继续由 P2 管理。配置见 [Core 接入配置](../backend/deployment/CORE_ACCESS.md)。
