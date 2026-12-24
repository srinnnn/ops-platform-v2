# 上海 SIT 首批业务试点

| 试点 | 板块 | 应用标识 | 执行方式 |
| --- | --- | --- | --- |
| ANF 与 HCO 活动复查 | P4 | p4-anf-hco-review（各自品牌及店铺） | 员工原工具 |
| BAPE 价格核验 | P4 | p4-bape-price-verification | Portal 提交；新版候选由员工端采集，Functions 核验 |
| 碧柔单日报 | P1 | p1-biore-daily-report | 服务端文件制表 |

公司 P4 上传复查基线为 GitLab master `bd3b165ac551254949f9098dd87f46424fdf8e85`。上海 SIT 发布 `1035424` 成功，业务方已报告初步跑通。回归仍需记录可核对的原任务号和文件回执。统一业务仓候选以 GitLab main 为合入目标。

## 分阶段构建

Bee 正式构建固定为 `p4-only`，使用 P4 自己的离线依赖清单。双仓推送前检查 ANF/HCO、BAPE v1 和碧柔 P4 v2 入口。显式本地验证 `sit-pilots` 会另外准备并核对 P1 锁定依赖，离线安装到独立 Python 环境，并检查 P1 回环 worker 与 Calc 合成公式回算。验证产物使用独立本地标签。[P4 构建说明](../delivery/p4/README.md) · [P1 构建依赖](../delivery/p1/README.md)

Bee 上海 SIT 使用 `ENV_ORIGIN=sit` 与显式 `OPS_P4_CONTAINER_PROFILE=first-pilots-shanghai-sit`。应用的普通变量 `OPS_FIRST_PILOTS_CONFIG_JSON` 仅接受 `review_pilots`、`daily_report` 两个键。P4 阶段使用 `review_pilots`。启用组合镜像的 P1 时再配置 `daily_report`，只填写登记的 `brand_id` 和 `application_id`，同源地址、前端目录和回环 worker 路由由镜像提供。凭据通过各自 Bee 保密变量单独注入。完成应用验收后再在 Core 启用相应 Portal 入口。

共享容器沿用 P4 `biore_web` 模式。可选的 `review_pilots` 数组逐项配置 `tool`、`brand`、`brand_id`、`application_id`、`shop_id`、`workspace_secret_env` 和可选 `label`。ANF、HCO 使用各自已登记的品牌 ID，工具为 `anf`。BAPE 使用 `bape`，店铺 ID 与本机 V24 精确一致。每项使用独立的 `OPS_P4_<范围>_WORKSPACE_SECRET`。Core 的 `shared_workload.review_pilots` 和 `shared_workload.workspace_scopes` 登记相同范围。对应员工能力按 Core 文档登记，分别核对查看、执行和文件动作。

停止回执验签沿用 `OPS_P4_STOP_PROOF_TRUST_JSON` 及独立的 Bee 保密变量。需要核对配置时，将普通变量 `OPS_P4_REQUIRE_PORTABLE_PROOF` 设置为 `0`，启动后从每个 P4 副本的 `/api/health` 读取 `portable_stop_proof.anf`、`.hco` 和 `.bape`。配置 `1` 时，ANF 与 BAPE 均须至少有一个已登记试点，且各自的全部已配置店铺范围均能精确匹配验签配置，否则容器停止启动。HCO 继续独立显示就绪状态。留空使用原有健康响应。上线前分别核对 Core 开通范围、P4 各副本配置及员工机工具签发，员工用实际复查验证结束回执。

可选 `daily_report` 对象使用 `core_origin`、`brand_id`、`application_id`、`routes_file`、`config_root`。路由文件采用 [历史 P1 配置](https://github.com/srinnnn/ops-platform-v2/blob/d988dd04c17f629c8c5d39a0dc6025058760c212/functions/config/p1-routes.example.json)，正式仅登记碧柔 P1，worker 上游设为 `http://127.0.0.1:8002`，前端静态目录为 `/app/biore/frontend`。启动时设置 `P1_WORKSPACE_STORAGE=core`，读取独立的 `OPS_P1_BIORE_WORKSPACE_SECRET`，临时目录随工作进程生命周期管理。报表配置随批准的制表规则提供。Portal 将 `/api/p4/` 和 `/p1/` 转发到同一业务 listener，保留碧柔 `/api/p4/v2/` 和健康检查。

P4 与 P1 从 Core 读取任务、进度和回执。归档回执结果未知时按原操作 ID 查询。旧 SQLite 先停写并取得一致性副本，再核对原任务号、文件摘要和回执。实际品牌开通按各自上海 SIT 业务验收执行。

## 业务 API 和验收

- ANF/HCO 使用 `/api/p4/v1/tasks` 创建、查找、上传原表和派发。任务完整结果包括原表与结果包的 Core 回执。员工端读取任务输入和回传时需要已验证租约。每品牌至少验收一个已授权员工和一次跨品牌拒绝。
- BAPE 用 `/api/p4/v1/bape/price-verifications/inspection` 预览表头，再提交已确认映射及目标价 Excel。新版候选员工端仅按 [采集接入说明](../p4/tools/bape/README.md) 导出、下载及上传原始ZIP；Functions从Core原表和原始ZIP调用固定原算法独立核验，唯一结果ZIP含原始采集及四份报告。旧员工自报结果和输出归档入口已拒绝三品牌写入，不能以旧本机VERIFY作为新版验收。当前仍须完成独审、正式镜像与客户端、真实店铺容量及SIT验收；后文历史测试不代表新版已上线。
- 碧柔 P1 先验证文件出表和授权交付，再以明确配置开启 Core 字段字典。[碧柔开发与启动说明](https://github.com/srinnnn/ops-platform-v2/blob/d988dd04c17f629c8c5d39a0dc6025058760c212/functions/biore-daily-report后端/README.md)和[文件模式说明](../biore-daily-report后端/README-拆分后端.md)提供受控规则、模板和测试入口。字典映射、精确 report 标识及脱敏样表由业务提供。
- 保持碧柔 P4 下载、派发和归档的原接口回归。业务验收按试点单独记源码、镜像、SIT 任务号、产物哈希与复核人。单项暂停时，撤下该应用开通及相应配置，保留任务和归档数据。

本地隔离验证、共享镜像构建、真实 SIT 任务验收和生产发布分别记证据。

## 本地验证记录

- P4 核心回归 14 项通过，覆盖碧柔网页及员工链路、新 P4 试点、授权归档和同一监听端口的分流。ANF 和 HCO 分别通过原工具及合成输入联调。BAPE 使用经清单核验的 V24 Chrome Lite 实包完成两笔合成核价，分别得到 PLU 一致和 SKU 差异。
- 碧柔 P1 后端 14 项、前端 5 项通过。全新 Alpine 3.22.1 rootfs 使用离线清单安装，两套虚拟环境成功启动 P4 与 P1。非 root 进程通过 Calc/UNO 将合成公式重算为 42。依赖核验使用 [运行时清单](../delivery/p1/runtime.SHA256SUMS)。
- 配置日报时，共享容器先检查 P1 worker 的回环健康接口，再启动对外监听。候选镜像构建和上海 SIT 业务验收待执行。旧 P4 外部工具全集仍依赖配套原工具和测试运行时，按各自回归记录验收。
