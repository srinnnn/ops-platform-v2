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


<a id="promotion-local"></a>
## 双品牌优惠活动本地预演

`p3.promotion_preview.promotion_preview(request, *, brand, shop, template=None)` 是本地函数，未向 HTTP 注册。调用方另传预期品牌代号 AAPE 或 BAPE 和店铺引用。请求、快照、可选模板都须与之相符。输入仅用于比较，无法证明身份、来源完整性或商家真实状态。正式接入要由 Core 核准范围并绑定来源版本。使用[开发规划](../../../governance/p3-promo/REQUIREMENTS.md)分阶段验收。

| 输入 | 格式 |
|---|---|
| request | `brand, shop, name, kind, settings, snapshot`。快照含 `brand, shop, observed_at, data`。时间有明确时区，券窗口按东八区。 |
| COUPON、LADDER | `claim, use` 各有 start、end。distribution 为 PRIVATE_QR，quantity 为发行量，per_person 为每人上限。普通券 channel 为 MINI_PROGRAM 或 OFFLINE。unit 为 AMOUNT 或阶梯专用 COUNT，benefit 为 REDUCTION 或 DISCOUNT，tiers 按门槛升序列出 threshold 和 value。件数用正整数，金额及折数用十进制文本，8.5 折输入 "8.5"。 |
| 参活商品 | scope 固定 ALL_SKUS，products 各行仅含 source_row、plu。每款所有规格参与。新建时 data 为空对象。重传指定 replace_activity，data.previous 含 activity、version、scope 和原清单 plu_codes。未取得旧版时差异为 null，禁止据此覆盖。 |
| SALE | settings 中 activity_banner、sale_banner 指定活动和专区标签。targets 提供 source_row、plu、zone、gender、category 和 target_price。groups 按 zone、gender、category 映射到 subcategory。navigation 每项填 zone、banner、title、image_ref 和 visible。分区本身的 banner 与 zone 相同。 |
| 专区快照 | data 中 attribute_id 为本店 Banner 属性编号，values 每项为 name、id。products 每项含 plu、status、current_price、banners。navigation 为原导航，字段同目标导航，另含 link。未读到原标签不能传空数组。旧标签也须在属性值中唯一命中。保留原值会导致跨区、跨小类时先核实，旧导航在异区使用同一标签或同一列表编号时不生成冲突链接。 |
| template | 指定 brand、shop、sheet、headers。传入本次已核对的表头数组，含空列。券用商品SKU模板第 1 行，专区用 SPU批量编辑第 2 行。只按唯一列名匹配，返回表头摘要、从 1 开始的列号和建议文本值。表头摘要不能代替原文件摘要。 |

返回 rows、issues、summary、输入与预览摘要、来源时刻及 `writes_performed: 0`。券返回规则和参活差异，专区返回逐款标签、价格和导航前后值。传入模板时另有 template.batches。券重传包含全部目标款，专区标签和售价分开，仅列有变化的字段。发生待核问题时状态为 NEEDS_INPUT，保留差异，批次为空。格式、范围或歧义错误抛出 PreviewError。PREVIEW_READY 仅说明本地预演通过。此函数不读写文件、不验真、不生成太阳码、不提交审批或配置。