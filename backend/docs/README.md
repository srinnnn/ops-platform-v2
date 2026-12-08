# Core 文档入口

Core的当前交付范围由[基础平台边界](../../governance/zh-CN/foundation-boundary.md)约束，已验源码、公司构建、SIT镜像和数据库记录见[固定基线](../../governance/foundation-baseline.json)。旧文档中的“当前”、任务编号、授权和NOT_RUN仅对应其注明的历史提交，不能替代新验收或扩大权限。

## 开发时优先阅读

| 内容 | 入口 |
| --- | --- |
| 接口与权限、反馈、任务、回执等契约 | [API_CONTRACT.md](API_CONTRACT.md) · [生成的OpenAPI](openapi.json) |
| 公共服务结构和依赖 | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 数据模型、迁移、索引及历史保全 | [DATABASE.md](DATABASE.md) |
| 构建、隔离配置及验证方法 | [DEVELOPMENT.md](DEVELOPMENT.md) |
| 日志策略和登录诊断 | [LOGGING_POLICY_V1.md](LOGGING_POLICY_V1.md) |
| 回执实施及约束 | [OPS_CORE_OPERATION_RECEIPT_IMPLEMENTATION_M0.md](OPS_CORE_OPERATION_RECEIPT_IMPLEMENTATION_M0.md)，同时以API和数据库现行增量为准 |
| 基础平台隔离验收应用 | [PLATFORM_VALIDATION.md](PLATFORM_VALIDATION.md) |
| 已发生的变更 | [CHANGELOG.md](CHANGELOG.md) |

`openapi.json`及`execution-envelope.schema.json`是生成器、CI和客户端使用的契约文件，不按旧日期删除。

## 保留的专项及历史材料

- 品牌管理、管理读取、Cursor对照及委托读取设计保留其业务约束，提案不等于已批准权限。
- 数据库HA、MySQL/PostgreSQL准备、双进程、共享文件存储和UAC报告保留实际测试范围，不能将合成测试改称真实环境验证。
- 日志缺口、ELK和运维确认、安全扫描整改报告保留未完成问题、安全依据及审计历史。
- 早期目标卡、综合验收、可靠性整改和试点发布记录保留追溯用途，不作为重新部署或开启Functions的操作授权。

## 已清理的重复计划

2026-12-08删除三份已被现行文档覆盖的早期计划：`BRAND_MODEL_GAP_MATRIX.md`、`DATABASE_PORTABILITY_GAP_MATRIX.md`、`CONTRACT_GAP_REMEDIATION_V1.md`。对应品牌规则见API契约与数据库说明，数据库适配见数据库及HA说明，错误分类整改已进入API/架构/数据库的历史章节。

原文可在清理前提交[`447a8c5`](https://github.com/srinnnn/ops-platform-v2/tree/447a8c5fe9408a8b85983940769d529a4251bc1f/backend/docs)中追溯。原文件内容/模式与本次文档维护记录绑定；不覆盖原交付清单或改写Git历史。
