# BAPE 采集与中台核价

历史 Windows 客户端仅使用固定包的浏览器导出、下载和上传能力，不接收原表、字段映射或核价请求。运营仍在原入口确认销售价列与 PLU/SKU 粒度；原表解析、商品和 SKU 核价、差异及完整性判断全部由 Functions 使用固定原算法独立完成。

本机侧车仅开放状态、浏览器连接、`captures` 和受控关闭证明。旧 `files`、`verifications`、批次及报告接口返回拒绝。每个任务在发起导出前持久化意图，提交结果未知时只查询原导出，不重复提交。当前账号与店铺校验沿用固定版本原浏览器适配器。

Functions 接口 `PUT /api/p4/v1/tasks/{tid}/bape-capture` 接收原始 ZIP 和采集事实，使用 Core 已归档原表重新核算。结果包包含原始导出、采集元数据和原版四份报告；原表保留在输入归档。原表和原有员工端单文件上限为 10 MiB。仅店铺 22 已确认的浏览器核价单允许 64 MiB 原始 ZIP 和 128 MiB 结果包，超限时结束核验并提示原因。浏览器核价复用原算法逐行读取的内容，核对所有商品、规格、售价和启用状态。目标表范围以外的条目也要核对。

[原版工具包准备脚本](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/functions/delivery/p4/prepare-bape-toolkit.py)随旧桌面入口保留在历史提交。Functions 的原计算源码保存在 `original/`，`source-sha256.json` 固定七个来源文件的字节摘要，来自 2026-12-08 已核快照；源仓无已提交 HEAD，不虚构 Git SHA。

| Windows 本机来源 | SHA256 |
| --- | --- |
| 当前账号 Chrome Lite 离线 ZIP | `26fff65a2e88da4a984c1afc34a14e21a0caeb76bb06ec1e9c4c99fb67099435` |
| 当前账号包 package-manifest.json | `fe48813afd5f429b474e37f6add8fcbe105b05d4118e403cabb6bf1b0091a987` |
| 历史 V24 Chrome Lite 离线 ZIP | `21ebeeef8e107ea422947d1e2ae13b9b1447b90d3d4dd209587068ec81dab359` |
| 历史 V24 完整基线 ZIP | `65aaaaa7e88304a77a00a8c21cd4cfc24e0066d600743e7f26b479fb11bcaa2d` |
| Chrome Lite 源清单中的 bape_launch/brand_api.py | `a1f7cd0a9aa310f19b405548698e9ffcc6c160a3126e4d9253992c9950bd4072` |
| bape_launch/prices.py | `d79c21e14fe6e04ed4d3b02e70f10d06adbb7d37c5bd540cc60e7e0118e6e2b7` |
| bape_launch/catalog_exports.py | `d909cb7f05794481bb0f5982baa07a4117cae819614c4bfc65b0d9ea046a04fc` |
| 当前账号包 bape_launch/verification_runs.py | `c078f03adfc2b99a61b735a75398244c5b4ed4e90f7b3b7805f85e592f2c4b9c` |
| 历史 V24 bape_launch/verification_runs.py | `9d0c74d802d305cd4a5c92ac2a3f88032065d6e391f169f502f7e699c87745c8` |

## 历史版本与现行校验

[原版启动和部署说明](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/functions/p4/tools/bape/README.md)仅供历史核对。旧桌面私有目录和浏览器控制依赖随原版客户端保存。当前公共插件不包含此套工具。保留项目使用各自授权范围核对原始导出、登录、回执与中台重算结果。

本地回归运行 `python -m pytest p4/tests/test_bape_collector_engine.py p4/tests/test_bape_pilot.py`。设置 `P4_TEST_V24_RELEASE` 指向固定解包目录后，可运行 `test_bape_v24.py` 的真实包侧车隔离检查。`test_bape_v24_combined.py` 使用同一固定包与本仓合成原始ZIP，验证服务端独立重算、归档及 portable 关闭证明；该测试不访问真实店铺。保留的 `P4_TEST_V24_FIXTURES` 仅为兼容旧测试调用入口，合成夹具来自本仓。

运行 `python -m unittest discover -s p4/tests -p test_bape_release.py` 检查发布文件完整性。提供固定的 `P4_TEST_CURRENT_ACCOUNT_PACKAGE` 后另验原包和篡改拒绝，缺包须单列未验。工具目录和内嵌运行环境按[原版打包测试](https://github.com/srinnnn/ops-platform-v2/blob/fc15c10c379ba019dc12e81c402e7c974643fed0/functions/p4/tests/test_bape_release.py)核对。
