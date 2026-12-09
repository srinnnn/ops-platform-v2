# 平台数据字典来源与维护

当前版本：`2026-12-09-official-overview-v1`，核实日期：2026-12-09。

官方来源：[总览 | 腾讯数据接入文档](https://mp.zhls.qq.com/youshu-docs/manual/youshu/metrics.html)。主控来源工作线通过浏览器读取官方正文，后端再次读取对应正文证据核对。正文证据SHA-256：`f2ff0d486305e5ff4eb7e37a64128e11f2886eedeff786d87900e2b6a2c34527`。本机原始证据位于`C:/Users/18092/ego/tencent-source-20261209/evidence/official-metrics-page.txt`，不作为构建依赖；运行所需资料与来源URL均已收录版本化JSON。

当前收录“总览→数据总览→今日概括”及“总览→数据总览→核心指标”，各五项（PV、UV、下单次数/下单数量、成交数量、成交人数）。仅收录本轮已选定并逐项核实范围，不代表官方指标全集、查询接口或物理表。“今日概括”的下单次数包含未支付；同页“实时分析”的同名指标描述不同，未混入。每日UV未在该位置写明去重键，未外推openid去重；今日UV及两组成交人数按各自原文保留去重说明。

两个组使用本目录标识`overview-today`、`overview-core`，字段键保留官方原名。数据类型及独立单位列尚未核实，均为null，并列入unverified_attributes；不把人、订单等语义推断成已核实的官方类型或单位。分钟级仅来自今日概括所选指标，不复用旧门户其他文章的更新频率。

历史空目录`2026-12-09-awaiting-source`继续可读取，其状态为awaiting_source、datasets为空。每个版本的catalog_sha256按原始JSON字节计算；筛选不改变摘要。

维护时在`backend/internal/core/platform_dictionary_catalogs/`新增以`平台.版本.json`命名的文件，按日期和后缀确定最新顺序，保留所有已发布旧版本不覆盖；所有字段必须给出目录sources中已列明的官方HTTPS来源。只允许本轮已核实的`mp.zhls.qq.com/youshu-docs/`来源；扩展平台或来源需明确审核代码和证据。未知属性必须显式null并标记。严格结构拒绝品牌/店铺/应用绑定等额外属性。提交审核、运行字典测试、构建并部署后才生效，不提供在线编辑或写入接口，不修改旧品牌字典和数据库。

本地验证：`go test ./internal/core -run TestPlatformDictionary -count=1`以及相同命令加`-tags baseplatform`。HTTP测试覆盖现有管理员授权、员工拒绝、未登录、撤销管理员、参数、两个正式分组、历史空目录、版本/摘要、筛选不修改原目录以及无写接口；加载器测试覆盖来源、未知属性标记、品牌/店铺混入及文件版本约束。
