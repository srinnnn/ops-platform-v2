---
document_id: OPS-P2-IMAGE-DOCS-API-CONTRACT-MD
title: "API 契约状态"
version: V1.1
status: DRAFT
created_at: 2026-11-05
updated_at: 2026-11-09
maintainer: "待用户指定（角色：ops-p2-image 文档维护负责人）"
applications: "ops-p2-image"
related_adrs: "见文档中心 ADR_INDEX.md"
---

# API 契约状态

实现状态：NOT_STARTED。当前没有已实现 endpoint、HTTP 状态码约定或可运行 JSON 业务请求。

后续契约必须明确 owner、消费者、版本、用户/品牌/板块/应用/操作权限、请求响应、空值/精度、错误、幂等/事务/重试、审计和兼容验证。

模板：[API_CONTRACT_TEMPLATE](https://github.com/srinnnn/ops-platform-docs/blob/main/07_TEMPLATES/API_CONTRACT_TEMPLATE.md)。不得把规划示例视为已实现接口。

## V1.1 公共协议依赖（Envelope 有限冻结 / 完整运行契约未冻结）

P2 Consumer Owner 岗位为 ops-p2-image 技术负责人，实际姓名 OWNER_UNCONFIRMED；来源接口负责人及其确认另待核验。实施前逐源确认 DAM/A/B 鉴权、查询/分页/限额、SKU/款号映射和错误恢复；区分未命中、来源故障、未查询及限流，不以空结果掩盖故障。多来源汇总保留独立状态，不默认批量下载素材。

[统一执行协议](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_EXECUTION_PROTOCOL.md) 和 [Runtime A/B 契约](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/V1_1_RUNTIME_CONTRACT.md) 为文档中心 main 上的全局契约草案事实源。用户已裁决采用 V1.1 正文：execution_target=EMPLOYEE_AGENT / SERVER_WORKER / SERVER_EPHEMERAL_BROWSER，使用 payload_ref。原任务两枚举及内嵌 payload 不作为当前协议方向；用户已批准 1.1-draft.1 已审核 Envelope 结构有限冻结，完整运行契约仍未冻结；本应用不宣称完整契约或消费者兼容性已通过。

消费者包括本模块前端/后端、core 和获准执行端，具体负责人实名仍待核实；Envelope 已冻结范围按中央记录固定，身份载体、租约/账号锁与幂等保留等运行策略不在此次有限冻结范围。无已发布客户端或实际 endpoint，不伪造旧版本兼容窗口或可调用路由。实施后按批准 schema 验权限/归属、租约失效、重复投递、取消/断线和 UNKNOWN 只回读不盲重试。

当前阶段为用户确认的 BASELINE：先完成契约评审与冻结，再决定开发范围；本次澄清不授予 DEVELOPMENT 或发布权限。

## 当前冻结与确认状态

协议标识 `1.1-draft.1`；ENVELOPE_STATUS=FROZEN_AFTER_APPROVAL；FULL_CONTRACT_STATUS=NOT_FROZEN。AUTH_STATUS=PENDING；LEASE_STATUS=PENDING；DATABASE_STATUS=PENDING；B2_SECURITY_STATUS=PENDING；CONSUMER_CONFIRMATION=PENDING。

唯一记录：[ENVELOPE_FREEZE_RECORD](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/ENVELOPE_FREEZE_RECORD.md)；[OWNER_REGISTER](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/OWNER_REGISTER.md)；[CONSUMER_CONFIRMATION_MATRIX](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/CONSUMER_CONFIRMATION_MATRIX.md)；[REMAINING_CONTRACT_GATES](https://github.com/srinnnn/ops-platform-docs/blob/main/docs/contracts/REMAINING_CONTRACT_GATES.md)。本仓不复制或另行维护冻结记录全文。

用户指定 API Owner 岗位为 ops-core 后端技术负责人，P1-P4 Consumer Owner 为各模块技术负责人，Runtime 为 Windows Agent/Server Worker 技术负责人，最终批准人为项目负责人；实际姓名尚未核实，均按中央人员登记保持 OWNER_UNCONFIRMED。岗位指定、仓库/PR 作者账号不等于人员任命或本人确认，本应用不得代签兼容确认。ARM 新 API 仍为 DRAFT，不在此次结构冻结范围。

原已审核协议文档 SHA256 `271ee042688d391745decb15b270e60ddae3576e637ccbdc1ddc3b4c55e46feb` 由中央记录绑定，不因本仓状态同步而改写；字段结构/168 项合成结构证据不等于认证、租约、数据库、B2 安全或消费者运行验证。当前仍 BASELINE，不产生 DEVELOPMENT、部署或发布授权。

## 2026-11-10 · 现有后端源码导入（待审核）

用户授权将下载目录中的“03-提交到ops-p2-image_后端及接口文档”提交到本仓库。原样导入 backend/、[来源接口文档](接口文档.md) 和根目录“仓库导入说明.md”，共 70 个文件。现有“业务实现 NOT_STARTED”描述指平台适配实现；仓库现已包含用于评审的外部源码，尚未验证符合平台架构、权限、数据库边界或多来源契约。

源码入口：backend/image_naming_ui/server.py；依赖：backend/requirements.txt。来源包缺少前端 dist 资源，运行依赖、路径、模型及 DAM 凭据须另行配置。来源接口说明不替代平台 API 契约或中央冻结记录。保留既有设计和历史文档，本次未创建数据库或连接外部服务。

已核对文档中心 main 当前阶段登记为 DEVELOPMENT，既有开发授权限定 Core；本次 P2 授权仅为用户指定的文件提交，不扩大到业务开发或部署。此任务为来源留档，未修改或运行来源业务代码，不代表平台适配完成或上线批准。

验证：70 个来源文件 SHA256 对比一致；常见凭据字段已检查，示例配置使用占位值；git diff --check 发现来源代码两处文件末尾空行（brand_image_import.py、collage_export.py），为保留原文件未改动；忽略 blank-at-eof 后其余空白检查通过。未执行业务测试，T1/T2/T3/T4=NOT_TESTED，部署/LIVE=NOT_RUN。


## 2026-11-10 · 本地交付修复（待审核，覆盖前次导入的未修复说明）

用户授权补齐运行、鉴权和装配问题，并明确允许本次跳过缺失的 software-delivery-control 1.6.3；长期治理规则保持。PUT 已增加会话、角色、品牌授权及同源校验；账号按明确品牌授权访问，撤销立即生效，品牌列表过滤授权，跨品牌管理要求完整授权。旧共享管理绕过已停用。修复浏览器 favicon 重置登录 CSRF、缺少货盘时返回错误等首次启动问题。

已补齐双仓前端装配（静态依赖检查及 SHA256 清单）、强制登录的本地启动入口、最小 Web 依赖和部署说明；Docker 构建检查装配产物，默认仅发布回环端口，旧 SSO 网络改为显式可选。见[运行与交付说明](../backend/deployment/LOCAL_DELIVERY.md)及[验证记录](DELIVERY_VALIDATION.md)。

当前可交付范围是独立工作台本地运行与测试，不等于已完成统一门户/Core UAC、ops_p2_db 迁移或真实 DAM/模型验收。SQLite 仍为独立本地适配器，未连接跨应用业务库；未更改中央冻结契约或虚构平台批准。历史 NOT_STARTED 和缺口记录保留为当时状态，本节为此次修复的当前描述。未合并 main、未部署，生产发布未授权。

### 工作台 Core 权限消费

工作台按请求读取 Core `GET /api/core/v1/me` 和 `GET /api/core/v1/me/permissions`。权限检查绑定品牌 ID、P2 应用 ID 和当前操作动作。Core 401、403、404 分别映射为会话无效、权限不足、资源不可见。依赖故障或身份响应不一致返回 503。现有工作台 `/auth/me` 在 Core 模式下以员工 ID 作为 username。详见 [Core 接入配置](../backend/deployment/CORE_ACCESS.md)。
