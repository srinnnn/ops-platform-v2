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
| AAPE | `POST /api/p3/v1/brands/{brand_id}/p3-aape-promotion-config` | `p3-aape-promotion-config` |
| BAPE | `POST /api/p3/v1/brands/{brand_id}/p3-bape-promotion-config` | `p3-bape-promotion-config` |

## 请求和响应

路径品牌 ID 使用 Core 登记值。浏览器请求发送同源员工会话、`Origin` 和与 Core CSRF cookie 相同的 `X-CSRF-Token`。JSON 请求须声明准确的 `Content-Length`，上限 2 MiB。服务端通过 Core 的 `/api/core/v1/me/permissions` 核对当前员工、同一品牌、`P3`、对应应用和 `view`。标准预览服务只向配置的 Core Origin 发送会话，不转发到重定向目标。当前入口不接受用户声明的员工 ID 或角色。

调价和排序预览的成功响应包含 `brand_id`、`application_id`、`source: "SUPPLIED_SNAPSHOT"`、`writes_performed: 0`、`status`、`summary`、`issues` 和业务明细。快照是调用方本次提供的参考，`observed_at` 是其声明的时间。服务端对响应对象中除 `preview_sha256` 外的字段按 UTF-8、字段名排序、紧凑 JSON 编码计算 SHA-256。相同预览结果产生相同摘要。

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

工作台从「创建配置任务」选择「优惠活动配置」。两个应用只用当前品牌对应的已核验中台范围，未登记到线上。每次读表前及返回结果前向 Core 核对相同员工、品牌与应用的 `view`、`execute`、`file.upload`、`file.download`，并要求 `/me/workbench-task-entry` 对该范围返回 `P3_PROMOTION_PREVIEW` 和 `AVAILABLE`。不借调价权限。服务端以中台品牌编号绑定工作簿的「中台范围」，此编号不代表商家店铺已验证。

表内预览路径的请求只允许 `kind`（COUPON、LADDER、SALE）、`operation` 及以下对应字段。JSON 整体不超过 2 MiB，文件不超过 1,500,000 字节。商家导入空表和中台填写模板用途不同。

| operation | 其他请求字段 | 结果 |
|---|---|---|
| template | 无 | 本品牌本类型的填写模板，返回 filename 和 file_base64 |
| preview | file_base64 | 解析中台 .xlsx，返回下述业务预览、file_sha256 和 preview_sha256。原清单移出款的行号见 removed_source_rows |
| export | file_base64、preview_sha256 | 用原文件重新计算。预览不一致返回 409，有问题返回 422。通过后返回待核对文件的 filename 和 file_base64 |

以上三个操作的成功响应都含 brand_id、application_id、kind 和 `writes_performed: 0`。活动预览摘要由当前员工、应用、品牌、类型、原表字节摘要和规则预览摘要依次用换行分隔后计算 SHA-256。它只用于一致性校验。工作簿、预览和结果不落库，无确认、发布或店铺写入接口。原清单缺失、原标签未知、价格或导航不清时不能下载结果。已核实没有标签时填「【已核实无标签】」。仅支持整款，参活商品最多 10000 款，不能拆开清单覆盖。

### BAPE 插件任务

BAPE 的同一个 POST 路径支持下列任务操作，均传 `operation` 和 `kind`。表内预览和 AAPE 的原有行为不变。接通任务需要中台身份校验、HTTPS Core、已登记的 BAPE 专属 P3 工作区，以及环境注入的店铺编号 `OPS_P3_BAPE_STORE_ID` 和专属工作区凭据 `OPS_P3_BAPE_WORKSPACE_BEARER`。本分支不配置实际授权。未配置任务时返回 503 和 `COLLECTION_NOT_CONNECTED`，仍可使用表内预览。遇到在途任务或结果未知先读原任务。

| 操作 | 其他字段 | 约束及结果 |
|---|---|---|
| prepare | request_id、file_base64 | 使用 32 位小写十六进制请求号和原表。相同请求对应同一任务，换文件须用新请求号 |
| task、history | task 传 task_id，history 无 | 按本人、店铺、应用、类型和环境读取当前进度或近期摘要。任务编号为 64 位小写十六进制 |
| claim | task_id、revision | 插件领取服务端限定的单步命令和回传票据。商品按每批最多 10 款核对，查询分批不等于分批覆盖清单 |
| report | task_id、revision、ticket、observation | 使用领取后返回的版本和票据。拒绝错店、错批次和过期回执。回传后从 task 读取进度 |
| task_export | task_id、preview_sha256 | 按任务内资料重算预览，摘要相同且问题清零才可下载待核对文件 |
| confirm | task_id、revision、preview_sha256 | 仅隔离测试支持。对照确认版本执行，版本过期返回 409，普通运行配置禁用 |

`readonly` 只核实商品库中销售和仓库的匹配情况，其他资料来自表内。任务工作区保存解析结果、操作进度、版本和回执，登录资料保留在浏览器。响应中的 `writes_performed: 0` 表示未执行实店写入。仅测试代码注入 `isolated` 和独立复查函数，测试使用临时插件清单和合成商家。模拟写操作发出前先记为结果待确认，恢复时查询原回执。仅登录中断且同一操作和版本明确未受理、无在途请求时可续办。P4 核对本次实际读回的规则、导入明细、领券码或标签、售价与导航。测试结果不证明商城接口兼容或店铺已配置。

### BAPE 商城原版空模板核对

本地联调时可向隔离任务传入已复核的原版券商品和 SPU 空工作簿。按原件摘要检查模板后，再按唯一表头定位文本列。模板摘要随任务记录并参与预览确认，恢复后不得换模板或改用简版继续。已发出的操作仅按原回执核实。网页上传字段保持不变，原始模板不由网页指定。普通运行配置仍只读。

普通券和阶梯券导入时，清除原模板的数据行占位内容，保留整款商品编码和前导零，不填 SKU。专区保留第一行分组及第二行表头。标签与售价文件仅填各自发生变化的商品，说明表、非目标列和已有校验保留。生成后在内存中逐行重读，核对文本类型、原值和未授权列。文件结构符合要求仅说明本地转换通过。[独立测试店的提交与读回](../../../governance/p3-bape-merchant/REQUIREMENTS.md)须由实际店铺标识、授权、批次及逐款结果证明。

### 预览规则

`p3.promotion_preview.promotion_preview(request, *, brand, shop, template=None)` 是表格解析后的内部规则函数。调用方另传预期品牌代号 AAPE 或 BAPE 和店铺引用。请求、快照、可选模板都须与之相符。输入仅用于比较，无法证明身份、来源完整性或商家真实状态。正式接入要由 Core 核准范围并绑定来源版本。使用[开发规划](../../../governance/p3-promo/REQUIREMENTS.md)分阶段验收。

| 输入 | 格式 |
|---|---|
| request | `brand, shop, name, kind, settings, snapshot`。快照含 `brand, shop, observed_at, data`。时间有明确时区，券窗口按东八区。 |
| COUPON、LADDER | `claim, use` 各有 start、end。distribution 为 PRIVATE_QR，quantity 为发行量，per_person 为每人上限。普通券 channel 为 MINI_PROGRAM 或 OFFLINE。unit 为 AMOUNT 或阶梯专用 COUNT，benefit 为 REDUCTION 或 DISCOUNT，tiers 按门槛升序列出 threshold 和 value。件数用正整数，金额及折数用十进制文本，8.5 折输入 "8.5"。 |
| 参活商品 | scope 固定 ALL_SKUS，products 各行仅含 source_row、plu。每款所有规格参与。新建时 data 为空对象。重传指定 replace_activity，data.previous 含 activity、version、scope 和原清单 plu_codes。未取得旧版时差异为 null，禁止据此覆盖。 |
| SALE | settings 中 activity_banner、sale_banner 指定活动和专区标签。targets 提供 source_row、plu、zone、gender、category 和 target_price。groups 按 zone、gender、category 映射到 subcategory。navigation 每项填 zone、banner、title、image_ref 和 visible。分区本身的 banner 与 zone 相同。 |
| 专区快照 | data 中 attribute_id 为本店 Banner 属性编号，values 每项为 name、id。products 每项含 plu、status、current_price、banners。navigation 为原导航，字段同目标导航，另含 link。未读到原标签不能传空数组。旧标签也须在属性值中唯一命中。保留原值会导致跨区、跨小类时先核实，旧导航在异区使用同一标签或同一列表编号时不生成冲突链接。 |
| template | 指定 brand、shop、sheet、headers。传入本次已核对的表头数组，含空列。券用商品SKU模板第 1 行，专区用 SPU批量编辑第 2 行。只按唯一列名匹配，返回表头摘要、从 1 开始的列号和建议文本值。表头摘要不能代替原文件摘要。 |

返回 rows、issues、summary、输入与预览摘要、来源时刻及 `writes_performed: 0`。券返回规则和参活差异，专区返回逐款标签、价格和导航前后值。传入模板时另有 template.batches。券重传包含全部目标款，专区标签和售价分开，仅列有变化的字段。发生待核问题时状态为 NEEDS_INPUT，保留差异，批次为空。格式、范围或歧义错误抛出 PreviewError。PREVIEW_READY 仅说明本地预演通过。此函数不读写文件、不验真、不生成太阳码、不提交审批或配置。