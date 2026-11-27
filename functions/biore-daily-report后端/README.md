# 碧柔日报服务

Python 3.12 文件制表服务使用 `biore_daily_report.web.app:create_app` 启动。
Core 网关路由、前端目录、构建与回归命令见[公司仓库使用说明](../README.md)。

### 单日报任务保存到 Core

碧柔试点 worker 使用 `P1_MODE=core`、`P1_WORKSPACE_STORAGE=core` 及独立的 `OPS_P1_BIORE_WORKSPACE_SECRET`。Core 须登记相同品牌下的 `P1/p1-biore-daily-report` 工作区。原表归档和读取使用工作区凭据，Core 重新核对员工执行与文件上传权限。成品下载继续使用当前员工的 Core 授权。启用字典时，配置的 report 与 Core 工作区及绑定一致。运行目录使用容器临时空间。

原表文件暂存在受控目录，收到 Core 文件回执后即可重新从 Core 取回。日报、异常及制作记录在 Core 文件提交和 SHA-256 核对后出现在下载列表。换容器或登录失效时，员工可以登录后继续同一任务。Core 尚未收到的原文件使用原提交标识补传。同一操作结果未知时先按原操作编号查回执。脱敏测试覆盖已提交后丢响应恢复。实际存量数据须在停写后的授权副本清点并核对文件回执。

该配置用于 Portal 单日报文件流程。区间制表、共享模板维护和浏览器采集沿用各自入口。汇总任务指标需要单独的 Core 聚合接口。

上海 SIT 启用前需部署 Core 的 P1 工作区 NAS 文件接口并完成范围登记。本地测试使用合成文件服务验证上述流程。

### 第二阶段：单日文件任务使用 Core 字段字典

保持第一阶段配置时沿用模板登记的 I1 表头。仅在 SIT 中确认品牌、应用、精确报表标识和本地字段关联后开启 `BIORE_CORE_DICTIONARY_ENABLED=1`。此开关作用于单日 `POST /api/runs`。在 worker 中配置：

- `BIORE_CORE_DICTIONARY_REPORT` 为 Core 登记的精确报表名。
- `BIORE_I1_DICTIONARY_BINDINGS` 指向受控 UTF-8 JSON 文件。顶层数组中每项含 `mapping_id`、`field_id`、`type_unit`、`rule`、`header` 五个字符串。`header` 为本地 I1 输入契约的列名，其他四项按已批准的 Core 映射逐项核对。空口径字符串原样保留。
- `P1_CORE_ORIGIN` 使用可信 Core HTTPS 地址。`OPS_BUSINESS_CORE_WORKLOAD_SECRET` 由 Bee 受控工作负载配置注入。员工会话仅用于任务首次绑定或重复确认，后台凭据在请求内使用。

员工提交后，后端先保存原任务和文件，再依次调用 Core 任务绑定、任务领证、字段字典查询。仅接受目标报表唯一匹配的 confirmed 映射。Core 的来源列名在 I1 文件识别和读取时映射至既有本地列；数值单位与规则必须精确吻合，订单、商品和页面指标继续使用各自现行口径。原始文件字节保持不变。

业务提交响应返回 `awaiting_dictionary` 表示任务已受理、仍待配置或 Core 回执。工作台“继续原任务”调用 `POST /api/runs/{job_id}/dictionary/resume`，复核员工归属和执行权限。首次取得可用映射后，任务记录保留来源关联、报表、`catalog_version` 和 `catalog_sha256`。已固定版本的执行中断后，沿原任务重取凭据并查询相同版本；摘要或映射不一致时暂停。任务查询及工作台提供实际采用的报表名、版本及摘要。

真实业务 report、受控关联文件、Core 可信任务绑定和工作负载领证仍须由 SIT 提供。缺少这些条件时任务保留，界面提示具体原因。
