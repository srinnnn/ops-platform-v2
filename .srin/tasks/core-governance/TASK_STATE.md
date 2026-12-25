# 中台治理第一批 · 工作分支核验记录

[原始要求](REQUIREMENTS.md) · [冻结条件](ACCEPTANCE.yaml) · [项目入口](../../../docs/CORE-GOVERNANCE.md) · [接口和消费者](../../../docs/SDK-INVENTORY.md)

- 本批分支为 `codex/core-governance`。基准 `7306631645d973796cc2326f08043a47438cc8da`。冻结条件摘要 `b1442a9040ba4003742672576c3a8d31762e7e2fe607e1b9fc1b67ff2322fad6`。
- 工作分支核对范围是中台规则、能力目录、增量和回执检查。未合入主线，未改 SDK、产品逻辑、权限、分支保护或公司流水线。缺证不放行，真实 SIT 待另行验收。
- 需求核对于 2026-12-23 16:55（北京时间）由 DeepSeek 根据脱敏目标独立评议。指出需固定清单来源、两个范围、反例基准、证据格式及缺项处理。已纳入上述冻结条件、[最低清单](../../../governance/core-catalog.json)和[执行说明](../../../docs/CORE-GOVERNANCE.md)。

## 仓库候选未通过交付核对

本轮运行 `run-20261223-091601`。工作分支已回读[候选 d256039f](https://github.com/srinnnn/ops-platform-v2/commit/d256039fbba5e750ffdede35986edfa063d1fc6d)。下列回执只对应这个提交，后续只更新任务记录也不能把原回执当作另一个提交的回执。测试环境为本机隔离用例和合成数据。仓外核对的候选内容摘要为 `70eb8f5f3d08cf53affaf153e4f1650a69afdf6d90570f8cf937ec612645efb0`。

| 核验 | 实测与结论 |
| --- | --- |
| 入口与范围 | 首页可定位职责、调用方和用例。4 对双语文档、7 项来源身份、3 个构建目录与 313 个业务模块的边界检查通过。来源核对覆盖 2,191 条映射及 772 条历史基础记录，公司构建未核验 |
| 变更边界 | 140 项仓库脚本测试通过，含 28 项治理用例。临时 Git 仓库验证合法变更、暂存区、未跟踪文件、重命名、品牌特判、跨品牌引用、SDK 路径和目录替换。同时篡改目录新增例外并写入品牌特判，两处均被拒绝 |
| 回执 | 独立原件与基准一致。用副本删除 HCO、删减基准、重复范围、挪用 AF 原件、替换提交、装配或运行编号、标记跳过、冒用实现者，9 项均被拒绝 |
| 存量 | 对照主线的 `backend`、`frontend`、`functions`、`employee-agent` 和 `.github` 树相同。冻结要求 4 项观测相符，未签发放行回执 |

## 独立专项回执

执行前固定用例和版本，12 个范围分开执行，47 次测试、46 个不同测试名、29 条预登记观察。AF/HCO 是同一品牌，店铺分别跑。AAPE 与 RITUALS 分进程执行同一条包含两种品牌判断的用例。以下列出每份原件 SHA256 前 12 位，完整摘要见仓外索引。专项仅覆盖表内行为，没有证明所有在用业务均可运行。

| 范围 | 通过次数 | 验证内容 | 原件摘要前缀 |
| --- | ---: | --- | --- |
| 中台 | 6 | 授权有效期、历史与重放 | `a2d3163029e4` |
| 治理项目 | 28 | 清单、边界及回执正反例 | `ffb174342f82` |
| 公共插件 | 1 | 解除回执丢失后不重复撤销 | `d01ec4cb8ecd` |
| AF（ANF） | 2 | 目标店铺、分类与排除条件 | `ae3348b8ab1d` |
| HCO | 2 | 目标店铺、分类与排除条件 | `63969384c71b` |
| BAPE | 1 | 断线续跑与未知结果防重发 | `acf55aefa5f1` |
| AAPE | 1 | 商家识别与错店拒绝 | `47020f60ce9a` |
| RAPIDO | 2 | P3 分页读取和 P4 选品回读 | `3472fafe1ff1` |
| Columbia | 1 | 券列表与隐藏行计数 | `63dda20188f6` |
| RITUALS | 1 | 商家标题与错误页头 | `9e25fa54b83b` |
| 碧柔 | 1 | 渠道和当前店铺识别 | `ea3203374f0a` |
| Nespresso | 1 | 同名规格分开读取与活动价范围 | `62cbc0ead01b` |

## 扩大回归后的阻断

| 本机检查 | 通过 | 失败 | 跳过 | 影响 |
| --- | ---: | ---: | ---: | --- |
| 公共插件 32 个测试文件 | 437 | 0 | 0 | 仅合成场景，未核实店铺、实际安装包和有历史账号 |
| Core 基础构建定向两组 | 466 | 2 | 7 | 含子测试。Columbia、碧柔各一项失败。隔离 MySQL、PostgreSQL 未提供 |
| P4 选取的 13 个测试文件 | 260 | 2 | 8 | AF/HCO 旧协议各失败一项，RITUALS 的 PDF 相关用例缺源码 |

以上与独立专项有重叠，不能相加。对照提交用相同方式复跑中台追加的 76 项与 P4 的 19 项，逐项结果与候选一致。以下问题在主线也出现，仍然阻止整体放行。

1. [Columbia 工作区用例](../../../backend/internal/core/task_workspace_test.go)要求排除额外复查登记，[实际判断](../../../backend/internal/core/review_runtime.go)包含该应用。基础与默认构建均失败。先核实工作区的许可范围，不能直接删断言。
2. 碧柔在基础构建收到 `BUSINESS_FUNCTION_NOT_RELEASED`，相同的持久化与重放用例在默认构建通过。核对[基础交付边界](../../../backend/internal/core/delivery_base.go)，保持历史业务默认关闭。
3. [旧试点任务](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/tests/test_pilot_tasks.py)通过[执行器](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/pilot_worker.py)调用 `/api/p4-collections`，AF/HCO 均返回 404。[当前应用](../../../functions/p4/tools/anf/anf/app.py)提供 `/api/reviews`。[现行输入用例](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/tests/test_prepared_input.py)18 项通过，不能代替旧协议核实。
4. [RITUALS 测试](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/tests/test_rituals_enrollment.py)缺少 `p4.rituals_pdf`。[公司侧来源清单](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/governance/evidence/p4-company-functions-objects.json)同时列有该模块和 `p4_collection.py`。需先确认保留原因和部署来源，不直接复制公司文件。

P4 归档用例使用固定 Core 夹具源码 `8f1a9cd1be8bc1361550225107cba947893d3760` 和本机 Go 1.26.2。与[固定工具链脚本](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/integration/run_validation.py)要求的 Go 1.27.3 不同，结果只计本机定向回归。

## 复审、证据和下一步

- 首轮技术复审指出历史目录漏判、特判误识别、目录可替换和 SDK 命名漏判。修正后独立复审同一候选，28 项治理测试通过。未绑定的存量分支、动态依赖和证据来源仍须独立核对。
- 独立产品走查核实首页及文档入口，查阅同版用例、日志和 12 份原件。原有旧客户端入口及已提交增量重跑说明已修正。
- DeepSeek 于 2026-12-23 17:40（北京时间）独立核对同一候选的脱敏检查结果。交付核对未通过。主线对照只能说明同样的问题已有，不能免除修复和验收。
- 原件按运行编号保存在受控的仓外位置。核对时先比对提交和完整摘要，再查明细。源码和真实业务分别判定。
- 下一步由中台核对基础构建范围、试点旧契约和缺件来源，补齐数据库条件并复跑。逐一核实已开通项目，完成后再推进 SDK 盘点、可信交付入口、插件及各品牌迁移。涉及公共 SDK 时先提交缺口和影响，等钱陈逐项同意。公司 SIT 待另行授权。

| 记录 | SHA256 |
| --- | --- |
| 装配清单 | `51022c2efd49325be099abcd67e35b9ecddb0f52474a82c460e882cc5336b802` |
| 专项预期 | `eca0131f300b014c27c20efb517aef0a4bc51c98af7b47539c1c4fe7f493746d` |
| 原件索引 | `6d95aeab3d1dbae0225ba3a886da4ccdfa6dd35ba749c5cafc07a6923348945a` |
| 边界用例 | `bdf4e02f90e88e0c8306511a8ed4b69ef38c7e2cc8a600e247cdae86b5cc3ed5` |
| 目录与特判同步篡改 | `393f31260b7a8f4383ca7670dc127fe7cedf39e1637e0bd65d47b96b3d461d98` |
| 回执反例 | `c04b7f2ae55984c201e1b83fdac82258e1bd8d379f416fea4615aad05aa5cf80` |
| 四项观测和证据引用 | `c734956534109e19f36b4bfa7dfcd2cf7bc3e8b4d7b73a7dc33047f61092c907` |
