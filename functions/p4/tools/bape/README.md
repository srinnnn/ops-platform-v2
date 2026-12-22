# BAPE 采集与中台核价

员工机仅使用固定包的浏览器导出、下载和上传能力，不接收原表、字段映射或核价请求。运营仍在原入口确认销售价列与 PLU/SKU 粒度；原表解析、商品和 SKU 核价、差异及完整性判断全部由 Functions 使用固定原算法独立完成。

本机侧车仅开放状态、浏览器连接、`captures` 和受控关闭证明。旧 `files`、`verifications`、批次及报告接口返回拒绝。每个任务在发起导出前持久化意图，提交结果未知时只查询原导出，不重复提交。当前账号与店铺校验沿用固定版本原浏览器适配器。

Functions 接口 `PUT /api/p4/v1/tasks/{tid}/bape-capture` 接收原始 ZIP 和采集事实，使用 Core 已归档原表重新核算。结果包包含原始导出、采集元数据和原版四份报告；原表保留在输入归档。原表和原有员工端单文件上限为 10 MiB。仅店铺 22 已确认的浏览器核价单允许 64 MiB 原始 ZIP 和 128 MiB 结果包，超限时结束核验并提示原因。浏览器核价复用原算法逐行读取的内容，核对所有商品、规格、售价和启用状态。目标表范围以外的条目也要核对。

包来源准备使用 `python delivery/p4/prepare-bape-toolkit.py --package <当前账号ZIP> --brand-id <Core登记ID> --output <新目录>`。它只验证并整理固定采集依赖，不代表真实商家及中台链路已验收。Functions 的原计算源码保存在 `original/`，`source-sha256.json` 固定七个来源文件的字节摘要，来自 2026-12-08 已核快照；源仓无已提交 HEAD，不虚构 Git SHA。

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

生产使用前在指定员工机校验安装包、BAPE 品牌和店铺、登录及只读取价范围，再通过业务验收。SIT 可使用合成本机服务验证完整派发、幂等、结果归档和下载链路。


## Windows 员工端启动

使用公司受控配置提供随机的 `P4_LOCAL_TOOL_BEARER`（至少 32 个 ASCII 字符）。专用 V24 进程与员工执行端读取同一值。将以下环境变量设为已安装 V24 的正式 release 目录、专用 P4 状态目录、已登记的店铺 ID 和显示名称。在包含 P4 源码与依赖的 Python 3.12 环境中，从功能仓根目录执行。

```powershell
python -m p4.bape_sidecar --release $env:BAPE_V24_RELEASE --state-dir $env:BAPE_P4_STATE --shop-id $env:BAPE_SHOP_ID --shop-name $env:BAPE_SHOP_NAME --port 18769
```

将员工执行端的本机工具地址设置为 `http://127.0.0.1:18769`。首次启动时状态目录须为空，并写入 COLLECTOR_ONLY_V1 标识；旧核价状态目录不能直接复用。侧车先核对 V24 包清单固定摘要与文件内容，在独占目录启动一个仅包含 BAPE 的 V24 LOCAL 应用，用该实例自身的一次性登录键建立内存会话，从 `/api/application` 取得 CSRF。所有写请求经 V24 既有会话、Origin 和 CSRF 校验。员工端只能调用白名单中的状态、采集、下载和关闭证明接口。会话到期后重启侧车，任务仍沿用原编号。

经授权需要人工登录商家时，操作员可在单独的 PowerShell 会话中运行以下命令打开该专用运行目录的 V24 浏览器，再在浏览器内完成登录。SIT 合成测试走夹具。

```powershell
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:18769/api/v1/brands/BAPE/prices/browser/connect' -ContentType 'application/json' -Body '{}' -Headers @{Authorization = 'Bearer ' + $env:P4_LOCAL_TOOL_BEARER}
```


已获批准的 V24 商品导出契约及配套证据由员工机管理员放在专用状态目录的 `runtime/price-browser/` 下，使用原 V24 的 `catalog-export-contract.json` 和证据摘要校验。店铺、本次运行账号和导出关联均须通过现有校验；缺契约时 `catalog_export_collection` 返回不可用，P4 显示待核实。批准的真实店铺配置、商家证据及浏览器身份由员工机管理。

从 Portal 使用短期任务授权时，管理端为侧车配置 `P4_BAPE_STOP_SIGNER_JSON`，使用独立的受控运行目录和签名密钥。侧车使用已批准包完成原始导出采集，并在专用 Chrome 会话关闭后签发停止回执；两者均严格校验发行目录和店铺导出契约。员工继续通过 Portal 提交和查看任务。侧车重启发现旧任务未确认停止时，先核对原任务及浏览器状态。配置和隔离验证见 [开发说明](../../../docs/DEVELOPMENT.md)。

侧车就绪后，从另一独立窗口启动 P4 设备进程（设备身份由 IT 预配）：

```powershell
python -m p4.pilot_worker --root $env:P4_DEVICE_STATE --local-origin http://127.0.0.1:18769
```

本地回归运行 `python -m pytest p4/tests/test_bape_collector_engine.py p4/tests/test_bape_pilot.py`。设置 `P4_TEST_V24_RELEASE` 指向固定解包目录后，可运行 `test_bape_v24.py` 的真实包侧车隔离检查。`test_bape_v24_combined.py` 使用同一固定包与本仓合成原始ZIP，验证服务端独立重算、归档及 portable 关闭证明；该测试不访问真实店铺。保留的 `P4_TEST_V24_FIXTURES` 仅为兼容旧测试调用入口，合成夹具来自本仓。

发行和交付准备检查可直接运行 `python -m unittest discover -s p4/tests -p test_bape_release.py`。设置 `P4_TEST_CURRENT_ACCOUNT_PACKAGE` 指向固定的当前账号 ZIP 时，同时实际验证全目录校验、篡改拒绝、工具集版本和摘要、内嵌运行环境；未提供该包时相关实包检查会明确跳过。
