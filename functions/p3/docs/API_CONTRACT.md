---
document_id: OPS-P3-READONLY-PREVIEW-V1
title: "P3 只读预览 API"
version: V1.0
status: DRAFT
created_at: 2026-11-25
updated_at: 2026-11-26
maintainer: "待用户指定"
applications: "ops-core、ops-portal、P3"
related_adrs: "ADR-019、ADR-022、ADR-023"
---

# P3 只读预览 V1

本地候选服务已实现以下 JSON 接口，由 Portal 消费。每次请求仅生成预览，返回 `writes_performed: 0`。当前发布范围为隔离验证。

| 品牌范围 | 方法和路径 | Core 应用 |
|---|---|---|
| BAPE | `POST /api/p3/v1/brands/{brand_id}/bape-price-previews` | `p3-bape-price-adjustment` |
| ANF 或 HCO | `POST /api/p3/v1/brands/{brand_id}/anf-hco-sort-previews` | `p3-anf-hco-new-product-sort` |

## 请求和响应

路径品牌 ID 使用 Core 登记值。浏览器请求发送同源员工会话、`Origin` 和与 Core CSRF cookie 相同的 `X-CSRF-Token`。JSON 请求须声明准确的 `Content-Length`，上限 2 MiB。服务端通过 Core 的 `/api/core/v1/me/permissions` 核对当前员工、同一品牌、`P3`、对应应用和 `view`。标准预览服务只向配置的 Core Origin 发送会话，不转发到重定向目标。当前入口不接受用户声明的员工 ID 或角色。

成功响应包含 `brand_id`、`application_id`、`source: "SUPPLIED_SNAPSHOT"`、`writes_performed: 0`、`status`、`summary`、`issues` 和业务明细。快照是调用方本次提供的参考，`observed_at` 是其声明的时间。服务端对响应对象中除 `preview_sha256` 外的字段按 UTF-8、字段名排序、紧凑 JSON 编码计算 SHA-256。相同预览结果产生相同摘要。

`PREVIEW_READY` 表示本批预览没有待处理的问题。`NEEDS_INPUT` 表示可查看已计算结果和需要处理的问题。响应禁止缓存。错误响应结构为 `{"error":{"code":"...","field":"..."}}`，按条件携带字段名。常见状态为 400 无效 JSON 或请求体长度不符、401 无会话、403 权限或防跨站检查拒绝、404 无该范围或端点、405 方法不支持、411 缺少有效的 `Content-Length`、413 超过大小、415 类型不支持、422 输入字段不合规、503 Core 授权不可用。共用入口未启用 P3 时返回 404。

## BAPE 价格预览

```json
{
  "mode": "DIRECT",
  "grain": "PLU",
  "targets": [{"source_row": 2, "code": "EXAMPLECODE01", "target_price": "10.00"}],
  "snapshot": {
    "brand_id": "b3fcfcc319ba669fae2a92780cc62601",
    "observed_at": "2026-11-24T12:00:00+08:00",
    "prices": [{
      "product_code": "EXAMPLECODE01",
      "sku_code": "EXAMPLECODE01RED",
      "product_id": "example-product",
      "sku_id": "example-red",
      "sale_price": "10.01",
      "tag_price": "20.00",
      "sku_status": "启用中",
      "price_type": "标准价格"
    }]
  }
}
```

沿用 V24 的 `DIRECT` 和 `PROMOTION` 两种模式。基础售价模式可附带 `effective_at`，使用 `+08:00`。单品直降传 `promotion`，包含非空 `name`、`starts_at`、`ends_at`、`audience: "ALL"` 和 `stores: "ALL"`，时间为 `+08:00` 且结束晚于开始。日期参数显示在预览中。

`grain: "PLU"` 展开指定款号的各 SKU。`grain: "SKU"` 精确匹配 SKU，可附 `product_code` 核对所属款号。销售价、吊牌价和目标价为正金额的小数字符串，保留到分。空值、浮点输入和不足一分的金额不会被转换为零或四舍五入。身份冲突、缺少 SKU、非启用及非标准价格、重复目标逐项列在 `issues`。响应 `rows` 返回原行号、商品及 SKU 标识、`current_price`、`target_price`、`tag_price`、目标减当前的 `difference`、`state`。上述样例输出价差 `"-0.01"`；相同基础售价为 `UNCHANGED`。促销价等于基础售价时仍保留该促销候选。

## ANF/HCO 新品排序预览

```json
{
  "listing_date": "2026-11-24",
  "groups": [{
    "category": "女上",
    "snapshot": {
      "brand_id": "e4df136a99874a164cf5910e8f8921c9",
      "observed_at": "2026-11-24T12:00:00+08:00",
      "rule_code": "example-rule",
      "published": true,
      "order": ["OLD-A", "NEW-WHITE", "OLD-B"]
    },
    "new_products": [
      {"code": "NEW-WHITE", "source_row": 2, "grade": "WHITE"},
      {"code": "NEW-SCENE", "source_row": 3, "grade": "SCENE_MODEL"}
    ]
  }]
}
```

调用方为同一个品牌提供所选日期已确认分类与分级的新品行，分类为「男上、男下、女上、女下、裙装」。新品按场景模特、模特、白底分级置顶，同等级按原始来源行排序。已在规则内的新品移动到前面，其他商品相对顺序不变。响应 `groups` 包含每组的 `rule_code`、`published`、`observed_at`、`new_products`、`before_order`、`proposed_order`、`changed`。上述样例的新顺序为 `["NEW-SCENE","NEW-WHITE","OLD-A","OLD-B"]`。已有规则未发布时标记 `RULE_NOT_PUBLISHED`，该组的 `proposed_order` 和 `changed` 为 `null`。品牌串用、原序重复、未分级和同批新品重复按输入错误拒绝。

## 接入状态

算法依据为 BAPE V24 的 `bape_launch/prices.py` 和 ANF 本地工具的 `anf/sort_workbooks.py`。只读候选复用行为与脱敏输入样例，输入至此模块前仍由来源侧完成表格解析、分类确认及快照采集。独立的实际后台读取、快照真实性核对和写入不属于本地结果。两项预览不创建后端任务或第二份持久化事实源。


## AFHCO 清仓配置隔离候选

状态为开发候选，业务计算移植自 AFHCO M48 标签 `v2026.12.17-m48` 的规则。应用标识为 `p3-anf-hco-clearance-config`，品牌限 ANF 与 HCO。提供 `POST /api/p3/v1/brands/{brand_id}/anf-hco-clearance-previews`，同源会话经 Core 核验品牌、P3、应用和查看权限。默认仍由 P3 总开关控制。

`mode` 支持 `new`、`rebuild`、`merge`，`gender` 为「男」或「女」，`category_date` 为 ISO 日期。前两种模式使用 `file: {file_id, authorization_id, sha256}` 和 `observed_at`，可附商品编码数组 `supplements`、`exclusions`。文件必须由 Core 同一品牌、模块和应用上传并经本人授权下载，P3 校验元数据、大小及摘要。也可提供本次合成的 `snapshot: {brand_id, observed_at, products}` 供隔离验证。合并使用 `snapshot: {brand_id, observed_at, categories}`，每个来源有 `id`、`name`、`count`、`codes`、`status: VALID` 和 `sync_status: SYNCED`，调用方负责取得来源数据并声明观察时间。该快照并不证明 Pioneer 当前状态。

预览返回目标分类、商品批次、成员数量及摘要，补剔差异或合并来源，`writes_performed: 0`。按本文件前述规则计算 `preview_sha256`，文件模式包含原件标识和摘要，不包含下载授权。原件上限 20 MiB，JSON 上限 2 MiB。Core 的实际上传上限及 Portal 代理限制独立生效，当前示例配置分别为 10 MiB 和 11m，原尺寸约 13.36 MiB 的文件不能直接通过默认配置。仅在隔离试验的网关与 Core 设置所需容量，须用同一条调用链验证。

可选 `POST /api/p3/v1/brands/{brand_id}/anf-hco-clearance-isolated-tasks` 仅为隔离替身，缺省关闭。Functions 需显式设置 `OPS_P3_CLEARANCE_ISOLATED_TASKS=1` 和品牌专属工作区凭据，Core 需独立配置同范围工作区且采用合成身份。操作 `freeze` 需 `task_id`、预览请求和 `preview_sha256`，服务重新计算后冻结。 `read` 需任务编号，`simulate` 与 `rollback` 需摘要和 `expected_revision`。Core 按员工执行权限检查写入，Functions 按本人读取并验证回执及版本。回滚操作为合成状态流转，使用同一执行权限，Pioneer 写入次数恒为零。当前工作区保存最近版本，不构成完整操作审计、员工机租约或真实执行的证据。

请求结果未知时按原任务编号读回，不自动重放。页面在浏览器会话中按员工与品牌暂存隔离任务编号，刷新后可读回状态，查无记录后的解锁、后续执行操作尚不能从恢复页继续。上传结果未知时保留操作编号，回执确认及继续流程仍待完成。浏览器授权过期时冻结前重新申请文件下载授权。现有任务、真实员工机执行、来源分类实时读取和生产环境均未接入此候选。
