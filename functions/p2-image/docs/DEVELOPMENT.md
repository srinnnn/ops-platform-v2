---
document_id: OPS-P2-IMAGE-DOCS-DEVELOPMENT-MD
title: "开发流程"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-09
maintainer: "待用户指定（角色：ops-p2-image 文档维护负责人）"
applications: "ops-p2-image"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# 开发流程

1. 按 AGENTS 阅读中心资料与本应用文档。
2. rg 搜索现有业务项目、依赖、模型和测试，优先复用。
3. 确认事实、接口、权限、数据与成功标准，未知关键项 BLOCKED。
4. 明确最小范围；Bug 先测试复现。
5. 最小实现、相关测试、diff 与复杂度检查。
6. 更新文档和适用 ADR，交付真实结果。

本仓库目前无运行时、依赖清单或测试框架，不提供虚假的安装/启动/测试命令。本轮不创建 Actions；后续新增需要授权。

用户已确认所有代码未开发；本轮不安排不存在的旧代码迁移。用户已确认当前处于 BASELINE，先评审并冻结契约，再决定开发范围；技术栈、适用契约及后续 DEVELOPMENT 范围仍须确认，不提前安排业务实现。

## V1.1 后续实现准入与验收

先按 [M0 事实清单](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/alignment/V1_1_CURRENT_STATE_REPORT.md) 确认新建项目基线；读取全局当前 APPROVED 架构及协议/安全设计的实际状态与批准范围，负责人确认 DEVELOPMENT 范围、接口 owner 冻结适用契约后才开始业务实现。SSO、数据库和外部来源关键事实未知时阻断对应实现，不猜请求头、凭据或连接配置。

后续定向验收：分别验证 DAM/A/B 命中/未命中/失败，不因任一来源命中跳过其余来源；限流退避、断点续查、重复批次和品牌越权。 T1 单元、T2 组件、T3 集成、T4 真实路径分别取证；当前四层均 NOT_TESTED，静态文档检查不替代产品验收。B2 执行另需 IT/安全/平台规则审批及专项真实验证。

2026-11-06 补充：用户已选择 V1.1 正文 execution_target 三枚举 EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER + payload_ref；1.1-draft.1 已审核 Envelope 结构现获用户有限批准（ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL）；FULL_CONTRACT_STATUS=NOT_FROZEN，完整运行语义不在该批准范围，不据此开启 DEVELOPMENT/发布。

后续先按 [本应用契约状态](API_CONTRACT.md) 与中央剩余门禁完成真实 Owner 核验和 Consumer 独立确认（当前 OWNER_UNCONFIRMED / CONSUMER_CONFIRMATION=PENDING），并分别确认 AUTH/LEASE/DATABASE/B2_SECURITY；不得由岗位名称、静态检查或中央结构测试代替这些批准。

## 2026-11-10 · 现有后端源码导入（待审核）

用户授权将下载目录中的“03-提交到ops-p2-image_后端及接口文档”提交到本仓库。原样导入 backend/、[来源接口文档](接口文档.md) 和根目录“仓库导入说明.md”，共 70 个文件。现有“业务实现 NOT_STARTED”描述指平台适配实现；仓库现已包含用于评审的外部源码，尚未验证符合平台架构、权限、数据库边界或多来源契约。

源码入口：backend/image_naming_ui/server.py；依赖：backend/requirements.txt。来源包缺少前端 dist 资源，运行依赖、路径、模型及 DAM 凭据须另行配置。来源接口说明不替代平台 API 契约或中央冻结记录。保留既有设计和历史文档，本次未创建数据库或连接外部服务。

已核对文档中心 main 当前阶段登记为 DEVELOPMENT，既有开发授权限定 Core；本次 P2 授权仅为用户指定的文件提交，不扩大到业务开发或部署。此任务为来源留档，未修改或运行来源业务代码，不代表平台适配完成或上线批准。

验证：70 个来源文件 SHA256 对比一致；常见凭据字段已检查，示例配置使用占位值；git diff --check 发现来源代码两处文件末尾空行（brand_image_import.py、collage_export.py），为保留原文件未改动；忽略 blank-at-eof 后其余空白检查通过。未执行业务测试，T1/T2/T3/T4=NOT_TESTED，部署/LIVE=NOT_RUN。


## 2026-11-10 · 本地交付修复（待审核，覆盖前次导入的未修复说明）

用户授权补齐运行、鉴权和装配问题，并明确允许本次跳过缺失的 software-delivery-control 1.6.3；长期治理规则保持。PUT 已增加会话、角色、品牌授权及同源校验；账号按明确品牌授权访问，撤销立即生效，品牌列表过滤授权，跨品牌管理要求完整授权。旧共享管理绕过已停用。修复浏览器 favicon 重置登录 CSRF、缺少货盘时返回错误等首次启动问题。

已补齐双仓前端装配（静态依赖检查及 SHA256 清单）、强制登录的本地启动入口、最小 Web 依赖和部署说明；Docker 构建检查装配产物，默认仅发布回环端口，旧 SSO 网络改为显式可选。见[运行与交付说明](../backend/deployment/LOCAL_DELIVERY.md)及[验证记录](DELIVERY_VALIDATION.md)。

当前可交付范围是独立工作台本地运行与测试，不等于已完成统一门户/Core UAC、ops_p2_db 迁移或真实 DAM/模型验收。SQLite 仍为独立本地适配器，未连接跨应用业务库；未更改中央冻结契约或虚构平台批准。历史 NOT_STARTED 和缺口记录保留为当时状态，本节为此次修复的当前描述。未合并 main、未部署，生产发布未授权。
