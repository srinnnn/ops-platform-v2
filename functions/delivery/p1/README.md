# P1 工作簿重算环境 / P1 workbook recalculation

目标平台为 Alpine 3.22、x86_64、Python 3.12。Calc 和系统 Python 的 UNO 来自 Alpine 已签名的 v3.22 main/community APK。`libreoffice-common` 提供的 LibreLogo 注册表要求 Writer 组件，离线闭包同时包含 Calc、Writer，并提供 `soffice`、`py3.12:uno`。[Alpine 官方包清单](https://pkgs.alpinelinux.org/package/v3.22/community/x86_64/libreoffice-common)

V2 组合目标从受控的固定离线目录读取 APK/wheel。依赖目录参数、哈希和配套包见 [V2 本地验证与离线构建](../../docs/V2_LOCAL_VERIFICATION.md)。

The V2 combined build uses an approved pinned offline bundle. See the V2 build instructions.

以下命令都在仓库的 `functions/` 下运行。准备依赖时使用隔离的 Alpine x86_64 环境和系统 Python 3.12，输出位置须为尚未创建的绝对目录。

Run these commands from `functions/`. Prepare the bundle in a separate Alpine x86_64 environment with Python 3.12 and a new absolute output path.

```sh
P4_RUNTIME_DIR=/mounted/p4-runtime sh delivery/p1/prepare-runtime.sh /build-output/p1-runtime
```

根镜像从依赖准备阶段读取 `apk/`、`wheels/`、`SHA256SUMS`，以 Git 中锁定清单的 SHA-256 为预期值离线安装。P1 和 P4 各用独立 venv。准备脚本和安装脚本也可单独执行用于复查制品。

```sh
sh delivery/p1/install-runtime.sh /mounted/p1-runtime "$P1_RUNTIME_SHA256" /opt/p1-python
```

默认使用 [Calc 配置](../../p1_platform/config/spreadsheet_engine.yaml)。可用 `P1_CONFIG_ROOT` 指定配置目录，或用优先级更高的 `P1_SPREADSHEET_CONFIG` 指定配置文件。Windows 本地兼容验证可参照 [COM 配置](../../p1_platform/config/spreadsheet_engine.windows.example.yaml)，将 `python` 指向已具备 pywin32 和 P1 依赖的解释器。

以运行服务的用户执行以下冒烟。脚本在临时工作簿中写入公式，调用重算引擎后核实 7 × 6 的缓存值为 42，并检查文件模式没有加载浏览器组件。以输出里的引擎和版本为准，业务口径和员工授权另在 SIT 验收。

The smoke check runs under the service account and uses Calc by default. Set `P1_SPREADSHEET_CONFIG` to select a specific configuration. Record the engine and version printed with the verified result of 42. Windows COM and Linux Calc require separate verification.

```sh
PYTHONPATH="$PWD" /opt/p1-python/bin/python delivery/p1/smoke-runtime.py
```

构建前的本地制品核验见[正式镜像就绪记录](../../../docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md)。

See the [formal image readiness report](../../../docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md) for host-side input verification.
