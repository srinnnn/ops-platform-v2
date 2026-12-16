# 先锋复查查询约定

已有先锋工作台的顶层隔离脚本发起只读请求。无需新页面、跳转、切店或读取页面内容。浏览器按站点策略处理登录信息，插件不读取和转发登录凭据。中台任务只传品牌、活动号和中台草稿绑定。

## 查询边界

查询域名固定为 https://unexapi.baozun.com 。使用 POST，固定 ANF 租户，两个店铺字段 storecode 与 unex-store-code 同时使用任务所属店铺。品牌 AF 在接口中为 ANF，对应 ANF0S01。HCO 对应 HCO0S01。只允许以下路径。

| 路径 | 请求 | 核实 |
| --- | --- | --- |
| /promotion-engine-operation/promotion/list | 店铺、促销类型及时间筛选，offset 每次增加 50 | success、总量、活动号唯一、店铺、活动区间和状态 |
| /promotion-engine-operation/promotion/{活动号} | 无请求正文，活动号为 P 后跟数字 | 租户、活动号、店铺三处一致，核对版本、规则及范围 |
| /pd-searcher/products/search-list | 以完整分类树查询，只取 spuCode，offset 每次增加 100 | 总数、页序、行数、唯一性、首尾复读 |

只接受已证实的指定分类。baseLimit 与 baseInfo.extensionInfo 都要排除额外过滤和已排除商品。条件树的分类编号保持顺序，查询结构为 OR → AND → AND → categoryList.code IN。详情修改时间仅代表活动配置，不能证明分类下的商品集合未变化。

## 结论边界

展示标签取自 displayTag，活动生效区间取自 beginTime 与 endTime。会员标签不是商品标签，不能据此推出展示标签独立有效期。时间重叠、适用商品交集、展示标签相同和优惠不能叠加是四种不同结论。仅有 sharable、shareType 不能证明不同优惠类型的结算优先级。缺证据的结论保留待确认。导出只返回受理标志，不进入查询流程。

查询异常、权限不足、活动变化或校验失败不得提交部分成功。仅使用已有的先锋和中台工作台，任务与用户、品牌、店铺、活动及原表预览绑定。
