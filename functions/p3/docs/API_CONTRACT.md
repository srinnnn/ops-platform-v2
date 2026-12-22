---
document_id: OPS-P3-READONLY-PREVIEW-V1
title: "P3 只读预览 API"
version: V1.2
status: DRAFT
created_at: 2026-11-25
updated_at: 2026-12-21
maintainer: "待用户指定"
applications: "ops-core、ops-portal、P3"
related_adrs: "ADR-019、ADR-022、ADR-023"
---

# P3 只读预览 V1

下表是原只读预览服务。每次请求仅生成预览，返回 `writes_performed: 0`。RAPIDO 的[中台标准](#rapido-platform)、[本机文件](#rapido-standard)和[模拟接口](#rapido-simulation)分别使用独立契约。

| 品牌范围 | 方法和路径 | Core 应用 |
|---|---|---|
| BAPE | `POST /api/p3/v1/brands/{brand_id}/bape-price-previews` | `p3-bape-price-adjustment` |
| ANF 或 HCO | `POST /api/p3/v1/brands/{brand_id}/anf-hco-sort-previews` | `p3-anf-hco-new-product-sort` |
| RAPIDO | `POST /api/p3/v1/brands/842552234f8c9496f6c55ba2359ae221/rapido-promotion-previews` | `p3-rapido-promotion` |

## 请求和响应

路径品牌 ID 使用 Core 登记值。浏览器请求发送同源员工会话、`Origin` 和与 Core CSRF cookie 相同的 `X-CSRF-Token`。JSON 请求须声明准确的 `Content-Length`，上限 2 MiB。服务端通过 Core 的 `/api/core/v1/me/permissions` 核对当前员工、同一品牌、`P3`、对应应用和 `view`。标准预览服务只向配置的 Core Origin 发送会话，不转发到重定向目标。当前入口不接受用户声明的员工 ID 或角色。

成功响应包含 `brand_id`、`application_id`、`source: "SUPPLIED_SNAPSHOT"`、`writes_performed: 0`、`status`、`summary`、`issues` 和业务明细。来源指调用方本次提供的数据。BAPE 和 ANF/HCO 的 `observed_at` 为调用方声明的快照时间，RAPIDO 直接使用本次提交的配置。服务端对响应对象中除 `preview_sha256` 外的字段按 UTF-8、对象字段名排序、无多余空格、中文不转义的 JSON 编码计算 SHA-256。相同预览结果产生相同摘要。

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

<a id="rapido-promotion-preview"></a>
## RAPIDO 常规促销标准草稿

下例为合成的满减输入。请求只接受下列七个字段，各档只接受 `threshold` 和 `value`。由服务端确定品牌、店铺、固定规则和草稿状态。

```json
{
  "name": "跨年满减",
  "starts_at": "2026-12-31T22:01:30+08:00",
  "ends_at": "2027-01-01T00:00:01+08:00",
  "kind": "AMOUNT_OFF",
  "tiers": [{"threshold": "100", "value": "10"}, {"threshold": "200", "value": "25"}],
  "scope": "SELECTED",
  "codes": [" xyZ ", "0010", "XyZ", "0009"]
}
```

| 项目 | 请求与结果 |
|---|---|
| 名称与档期 | `name` 为 1 至 160 个字符，不含首尾空格或控制字符。起止时间精确到秒，使用 `YYYY-MM-DDTHH:mm:ss+08:00`。结束时间须晚于开始时间。 |
| 阶梯 | 至少一档，门槛按数值严格递增。门槛和优惠值均为十进制字符串。没有固定末档。 |
| 满减 `AMOUNT_OFF` | 门槛和减额均为正金额，整数部分至多 12 位，小数至多 2 位，减额不超过门槛。结果保留两位小数。 |
| 满件折 `QUANTITY_DISCOUNT` | 门槛为正整数件数，折扣大于 0 且不超过 10。`{"threshold":"2","value":"8.5"}` 表示满 2 件打 8.5 折。折扣去掉无意义的小数尾零。 |
| 全部商品 `ALL` | 必须传 `"codes":[]`。 |
| 指定商品 `SELECTED` | `codes` 为非空货号字符串数组。单个货号去掉首尾空格，保留前导零和大小写，按 Unicode 码点排序。空项、重复、内嵌空白、控制字符或逗号等分隔符会导致整次请求失败。 |

上例返回 `status="PREVIEW_READY"`、`issues=[]`、`summary={"tier_count":2,"code_count":4}`。`standard` 含上述七项规范化输入，例如第一档为 `{"threshold":"100.00","value":"10.00"}`，货号为 `["0009","0010","XyZ","xyZ"]`。另含以下服务端固定字段。

| 含义 | `standard` 字段 |
|---|---|
| 草稿及范围 | `schema="rapido-promotion-v1"`、`state="DRAFT"`、`brand_id="842552234f8c9496f6c55ba2359ae221"`、`shop_id="sit-rapido-review"` |
| 开启、每天生效、不限时段、全会员 | `enabled=true`、`period="DAILY"`、`time_limit=false`、`members="ALL"` |
| 允许优惠券，其余约定选项关闭 | `allow_coupon=true`、`allow_points=false`、`allow_cash_coupon=false`、`restore_market_price=false`、`allow_red_packet=false`、`allow_balance=false` |

响应顶层 `standard_sha256` 为整个 `standard` 对象的 SHA-256。`preview_sha256` 覆盖包含 `standard_sha256` 在内的整个响应，排除 `preview_sha256` 自身。两者采用前述相同的 JSON 编码，输出 64 位小写十六进制。仅调整货号顺序或把 `"10"` 改成等值金额 `"10.00"` 时，两者均保持不变。

字段错误返回 422，例如 `{"error":{"code":"DUPLICATE_CODE","field":"codes[1]"}}` 表示第 2 个货号重复。`tiers[0].value` 表示第 1 档的优惠值。失败时不返回部分标准。格式版本和摘要仅用于核对内容，不能作为已批准活动版本或商家执行回执。

<a id="rapido-platform"></a>
## RAPIDO 中台标准（源码候选，未部署）

仅在已登记的 [P4 试点服务](../../docs/API_CONTRACT.md#rapido-platform)挂载，沿用其中的员工、场次请求头和授权规则。以下路径均为 `POST /api/p3/v1/rapido/standard/{操作}`。品牌为 RAPIDO，应用为 `p3-rapido-promotion`，店铺为 `sit-rapido-review`。与原本机文件模式共用路径，各自独立保存。

| 操作 | 请求与结果 |
| --- | --- |
| `activities` | 读取已保存列表或请求本人插件更新列表。后续用编号区分同名场次 |
| `template` | `{}` 返回本场 Excel 文件。只预填登记信息，品牌未定时由运营按定稿填写 |
| `preview` 或 `manual` | 前者以 `application/octet-stream` 传本场 .xlsx 原件，后者传 `{standard,coverage,exclusion,excluded_codes}`，其中 `standard` 使用[草稿输入](#rapido-promotion-preview)。返回 `record.state=PREVIEW` |
| `confirm` | 仅传 `{version,standard_sha256}`。返回 `record.state=CONFIRMED`、确认人和时间。与当前确认版本及摘要相同则读回原记录 |
| `current` 与 `history` | 前者传 `{}` 读取当前 `record`，尚未确认时为 null，传 `{version}` 指定旧版。后者传 `{}`，返回按版本倒序排列的 `records` |

预览与确认须有本应用的查看及执行权，其余操作需要查看权。预览按本人和场次保存 30 分钟内有效的草稿。重新预览、更新活动列表或确认新版可能使原草稿失效。确认冲突返回 409，先读当前版，再决定是否重新预览。仅确认的版本可作复查依据。适用品牌按独立定稿确认，不能用实选商品推断，不会修改商家后台。

<a id="rapido-standard"></a>
## RAPIDO 本机标准文件与确认版本

仅[专用工作台](../../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)提供。操作人员须使用已授权的本机会话，RAPIDO 的 `p3-rapido-promotion` 须启用并具备 `view` 和 `execute`。本机确认仅供 P4 复查，不代表平台审批，不提交商家配置。原手工预览仍止于草稿。

下表均为 `/api/p3/v1/rapido/standard/` 下的同源 POST，校验 `Origin` 和 `X-CSRF-Token`，不带查询参数或内容编码。除文件外，正文使用紧凑的 `application/json`，不超过 512 字节。

多场模式由启动方登记授权列表。查询列表不带场次请求头，其他三个操作均须在 `X-Rapido-Activity` 传入列表中的 `rule_id`。原单场快照模式不接受场次请求头或列表查询。

| 路径后缀 | 正文 | 成功结果 |
|---|---|---|
| `activities` | `{}` | 多场模式返回 `mode`、`activities`。每场包含 `rule_id`、`name`、`kind`、`starts_at`、`ends_at` 和 `coverage`。列表档期用于识别场次，标准档期取自文件 |
| `current` | `{}` | 当前适用的已确认版本，没有时 `record=null` |
| `preview` | `application/octet-stream`，原始非空 `.xlsx` 文件，最大 2 MiB | 返回 `PREVIEW`。多场模式按会话和场次各保留一份待确认内容，重新预览只清空本场旧草稿，不落库 |
| `confirm` | 仅 `version`（正整数）和 `standard_sha256`（64 位小写十六进制） | 按预览引用确认，事务内追加并读回 `CONFIRMED`。相同当前版本和摘要只读回原记录 |

[文件解析](../rapido_file.py)核对「活动标准」「商品清单」两张工作表、模板标记、登记活动身份、档期、档位、参加及排除货号。禁止公式、宏和外部链接。排除情况分别为 `UNKNOWN`、`NONE`、`LIST`，未确认不能按无排除处理。时间按北京时间精确到秒，文本货号保留前导零和大小写。未收到定稿时保留空白模板，不能据实店值生成确认标准。

单场操作成功响应含 `mode` 和 `record`。非空记录包含 `state`、`version`、`standard_sha256`、`confirmed_at`（预览为 `null`）、`name`、`kind`、`starts_at`、`ends_at`、`tiers`、`scope`、`code_count`、`exclusion` 和 `excluded_count`。多场模式另含 `rule_id`、`coverage`。确认引用由服务端校验，不接收页面自报的确认人、状态或完整标准。

`coverage` 为 `RAPIDO`（仅 RAPIDO）或 `RAPIDO_BEANPOLE`（两个品牌共用）。尚未确定时，列表显示 `UNCONFIRMED`，模板 B6 留空。运营须按独立定稿选择其中一个明确范围，不能用实选商品推断。若与登记或原确认范围冲突，停止确认。

[本机 SQLite](../rapido_versions.py) 按实店 `LOCAL` 和演练 `SAMPLE` 分别保存在仓库外的 `rapido-local.sqlite3` 与 `rapido-sample.sqlite3`。表 `standard_versions` 以 `(stream, version)` 为主键，按模式、本机操作人员标识摘要、品牌、店铺、适用范围和登记活动区分版本。标准摘要覆盖绑定信息和规范化内容。确认时从第 1 版起递增，变更后须重新预览并确认，旧版保留。读取时复核记录校验值、绑定、状态、版本及标准摘要。只保存确认标准及其元数据，不保存商家快照或商家商品明细。

[多场匹配](../rapido_activity.py)按本人、模式、品牌、店铺和活动编号定位，复核名称、类型及适用范围。仅实况档期变化时仍沿用原登记和已确认版本。若匹配出多个版本序列则停止，不能按日期或版本号猜选。确认事务内再次校验归属，避免同时确认不同品牌范围的首版。

请求不符返回 400，登录或权限失效返回 401 或 403，超限返回 413，文件错误返回 422 并提示修正位置。版本冲突或校验失败返回 409，服务不可用返回 503。确认中断先查询 `current` 核对版本和摘要，未查明时不得重发。

<a id="rapido-simulation"></a>
## RAPIDO 本地模拟

本地工作台通过 `WORKSTATION_RAPIDO_CORE_FIXTURE` 指定 Core 测试程序后，以下接口仅供合成员工使用。版本、模拟商城和复查历史仅在本次服务运行期间保留。独立预览服务与共用 Functions 入口均不提供这些接口。

请求均为同源 POST，使用 `application/json`、`Origin` 和 `X-CSRF-Token`，请求体上限 2 MiB。成功响应含 `simulation: true`。下表的 `{base}` 为 `/api/p3/v1/brands/{brand_id}/rapido-promotions`，品牌与预览相同。版本引用由 `activity_id`（32 位小写十六进制）、`version`（从 1 递增的整数）与 `standard_sha256` 组成。

| 路径 | 请求体 | 结果 |
|---|---|---|
| `{base}` | `{}` | `items` 按确认顺序倒序返回本人的版本引用、`name`、`confirmed_by`、`confirmed_at` 和 `configuration` |
| `{base}/confirm` | 版本引用和 `input`（预览的七项输入） | 确认并读回版本，模拟配置后返回详情 |
| `{base}/detail` | 版本引用 | 返回确认信息、`standard`、`configuration` 和 `reviews`，不发起新复查 |
| `/api/p4/v1/rapido/promotion-reviews` | 版本引用 | 重新读取当前模拟配置，追加本次复查并返回详情，最新记录在前 |

确认前，本地服务须核对当前员工会话中成功预览的记录。确认和复查时须重新核对对应应用的执行权限及版本引用。

P3 重算标准和摘要，按全体会员、六项优惠选项、秒级档期及阶梯生成表单。模拟配置的活动名称最多 20 个 UTF-16 代码单元，指定货号须与商品编号一一对应。预检通过后，测试 Core 核对 `view` 和 `execute`，按员工、品牌、店铺、活动和版本保存标准并读回。标准内部保留 `state="DRAFT"`，确认人、时间与版本单独记录。同一版本重复提交相同内容只读回原记录，内容冲突返回 409。修改后需重新预览并确认下一版。

模拟写入后另行读取配置。`configuration` 区分未提交（`NOT_SENT`）、回执有效且读回一致（`VERIFIED`）、有差异（`DIFFERENT`）和结果待确认（`UNKNOWN`）。回执缺失或结果不明时不重发，不继续写入该活动的新版本。

P4 只接收版本引用，从 Core 取回标准并核对摘要。每条 `reviews` 记录含版本引用、`checked_at`、`outcome`、字段差异 `differences`（`field`、`expected`、`actual`）、`missing_codes`、`extra_codes` 和 `issues`。读全且一致为 `PASS`，完整数据存在差异为 `FAIL`，证据不足为 `UNKNOWN`。复查不改变模拟活动。

## 只读预览接入状态

BAPE 和 ANF/HCO 分别参考 BAPE V24 的 `bape_launch/prices.py` 和 ANF 本地工具的 `anf/sort_workbooks.py`。表格解析、分类确认及快照采集由来源侧完成。

RAPIDO 手工预览接口仅按常规促销规则生成草稿，不读取商家实况。共用 Functions 入口默认关闭。获准环境需按 [P3 运行说明](../README.md) 启用预览并配置同源转发，核对 Core 许可查询可达、应用已登记、品牌已开通及员工拥有对应 P3 应用的 `view`。P4 复查权限不能代替该授权。本地合成测试不代表目标环境已开通。

三个预览接口均仅处理本次请求，不落库、不创建后端任务或文件、不写商家后台。正式版本保存和跨域复查仍需另行接入并验收。
