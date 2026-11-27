---
document_id: OPS-CORE-BRAND-MODEL-GAP-MATRIX-V1
title: "Core 品牌主数据管理 V1"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020；ADR-006、009、010仍DRAFT"
---

# BRAND_MODEL_GAP_MATRIX

审计基线：c7b66613a6e4f736c87604bcbadbf480c7bff0c7。现有Repository为GORM直接事务操作，不另造Repository框架。

| 项目 | 基线实际能力 | 本任务差距/方案 |
|---|---|---|
| 字段 | ID、Name、Status、Epoch、Revision | 复用Name，新增official_name可空、aliases多值、verification_status |
| 唯一约束 | ID主键；Name无唯一约束 | 新增归一化搜索词哈希主键保留表；事务原子插入+owner回读保护并发 |
| revision | int64；saveRevision PK+旧版本CAS | 原样复用，更新必须expected_revision，冲突409 |
| 状态 | ACTIVE/INACTIVE；新建INACTIVE | 存储/旧status保留，新增brand_status ENABLED/DISABLED映射 |
| 删除 | 停用递增access_epoch，无物理删除品牌接口 | 保留历史关系/业务数据，恢复不复活旧授权 |
| 权限关联 | BrandMembership、ModuleMembership、Grant、BrandApplication以ID关联 | 不新增自动授权；仅超管可写，委托范围无法表达则继续fail-closed |
| 列表/详情 | /brands授权目录、/admin/brands超管目录，无详情 | 原列表增加q，新增GET /brands/{brand_id}，权限沿现有读取边界 |
| 名称搜索 | 无official/alias搜索 | 大小写折叠、空白折叠；组合别名仅精确匹配原指定两个品牌 |
| 审计 | 事务内brand.create、brand.update，缺前后摘要 | BRAND_CREATED/UPDATED/DISABLED/ALIAS_UPDATED；actor/brand/revision/request_id/time及前后摘要 |
| 迁移 | 0001、0002_core_ha显式CLI，不启动DDL | 0003品牌增量；无候选导入；冲突先预检，DDL失败保留，不自动down |

回滚边界：增量字段/保留表不删除既有关联；不得回滚运行仍可能写旧Name的新旧混用版本。生产迁移/备份恢复未授权且未测；MySQL DDL不保证原子回滚，部分迁移停止人工核对，不能自动删除或回放。无需BrandV2或第二套品牌主表。
