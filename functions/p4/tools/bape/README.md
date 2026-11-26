# BAPE 员工端核价

P4 通过已安装的 Windows V24 本机服务获取 PLU/SKU 核验明细。员工端绑定的 V24 服务须返回与任务 `shop_id` 完全相同的 `store_id`。管理员提供回环服务地址与本机认证配置。Portal、P4 任务和 Core Envelope 均不接收浏览器配置或本机文件路径。

品牌工具集通过 Core 按 BAPE 品牌及 `p4-bape-price-verification` 当前权限列出批准的 V24 Chrome Lite ZIP。发布准备使用 `python delivery/p4/prepare-bape-toolkit.py --package <原ZIP> --brand-id <Core登记ID> --output <新目录>`。准备脚本核对原包摘要并生成下载清单及校验文件。员工下载后按本机安装流程配置侧车。

员工端读取已核验品牌和店铺状态，上传与任务 SHA256 相符的目标表，再请求 `/api/v1/brands/BAPE/prices/verifications`。两次 POST 使用同一 P4 任务编号作为 V24 幂等键。适配器按原操作查询批次，读取 V24 的 summary 和 details.csv，核验范围、来源、结果统计、字节摘要和 Core 文件回执。运营确认销售价列及 PLU/SKU 粒度。V24 保留商品和 SKU 对照、空值、原价精度、商品导出时点、差异与不完整判定。

| Windows 本机来源 | SHA256 |
| --- | --- |
| V24 Chrome Lite 离线 ZIP | `21ebeeef8e107ea422947d1e2ae13b9b1447b90d3d4dd209587068ec81dab359` |
| V24 完整基线 ZIP | `65aaaaa7e88304a77a00a8c21cd4cfc24e0066d600743e7f26b479fb11bcaa2d` |
| Chrome Lite 源清单中的 bape_launch/brand_api.py | `a1f7cd0a9aa310f19b405548698e9ffcc6c160a3126e4d9253992c9950bd4072` |
| bape_launch/prices.py | `d79c21e14fe6e04ed4d3b02e70f10d06adbb7d37c5bd540cc60e7e0118e6e2b7` |
| bape_launch/catalog_exports.py | `d909cb7f05794481bb0f5982baa07a4117cae819614c4bfc65b0d9ea046a04fc` |
| bape_launch/verification_runs.py | `9d0c74d802d305cd4a5c92ac2a3f88032065d6e391f169f502f7e699c87745c8` |

生产使用前在指定员工机校验安装包、BAPE 品牌和店铺、登录及只读取价范围，再通过业务验收。SIT 可使用合成本机服务验证完整派发、幂等、结果归档和下载链路。


## Windows 员工端启动

使用公司受控配置提供随机的 `P4_LOCAL_TOOL_BEARER`（至少 32 个 ASCII 字符）。专用 V24 进程与员工执行端读取同一值。将以下环境变量设为已安装 V24 的正式 release 目录、专用 P4 状态目录、已登记的店铺 ID 和显示名称。在包含 P4 源码与依赖的 Python 3.12 环境中，从功能仓根目录执行。

```powershell
python -m p4.bape_sidecar --release $env:BAPE_V24_RELEASE --state-dir $env:BAPE_P4_STATE --shop-id $env:BAPE_SHOP_ID --shop-name $env:BAPE_SHOP_NAME --port 18769
```

将员工执行端的本机工具地址设置为 `http://127.0.0.1:18769`。首次启动时状态目录须为空。侧车先核对 V24 包清单固定摘要与文件内容，在独占目录启动一个仅包含 BAPE 的 V24 LOCAL 应用，用该实例自身的一次性登录键建立内存会话，从 `/api/application` 取得 CSRF。所有写请求经 V24 既有会话、Origin 和 CSRF 校验。员工端只能调用白名单中的状态、上传、核验与报告接口。会话到期后重启侧车，任务仍沿用原编号。

经授权需要人工登录商家时，操作员可在单独的 PowerShell 会话中运行以下命令打开该专用运行目录的 V24 浏览器，再在浏览器内完成登录。SIT 合成测试走夹具。

```powershell
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:18769/api/v1/brands/BAPE/prices/browser/connect' -ContentType 'application/json' -Body '{}' -Headers @{Authorization = 'Bearer ' + $env:P4_LOCAL_TOOL_BEARER}
```


已获批准的 V24 商品导出契约及配套证据由员工机管理员放在专用状态目录的 `runtime/price-browser/` 下，使用原 V24 的 `catalog-export-contract.json` 和证据摘要校验。店铺、操作员和导出关联均须通过 V24 现有校验；缺契约时 `catalog_export_verification` 返回不可用，P4 显示待核实。批准的真实店铺配置、商家证据及浏览器身份由员工机管理。

从 Portal 使用短期任务授权时，管理端为侧车配置 `P4_BAPE_STOP_SIGNER_JSON`，使用独立的受控运行目录和签名密钥。侧车复用已批准的 V24 SIT 包完成核价，并在专用 Chrome 会话关闭后签发停止回执。员工继续通过 Portal 提交和查看任务。侧车重启发现旧任务未确认停止时，先核对原任务及浏览器状态。配置和隔离验证见 [开发说明](../../../docs/DEVELOPMENT.md)。

侧车就绪后，从另一独立窗口启动 P4 设备进程（设备身份由 IT 预配）：

```powershell
python -m p4.pilot_worker --root $env:P4_DEVICE_STATE --local-origin http://127.0.0.1:18769
```

本地回归可在同一 Python 环境运行 `python -m pytest p4/tests/test_bape*.py`（Windows 可显式列出三个测试文件）。`P4_TEST_V24_RELEASE` 指向已解包原始发布目录时，可验证实际 LOCAL 登录、CSRF、幂等和受限 VERIFY 接口。设置 `P4_TEST_V24_FIXTURES` 指向同版本 aape-bepe 仓库的 tests 目录后，合成商品导出夹具再跑 PLU/SKU 完整归档。
