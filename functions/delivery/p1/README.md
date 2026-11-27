# 碧柔 P1 文件模式镜像依赖

目标平台为 Alpine 3.22、x86_64、Python 3.12。Calc 和系统 Python 的 UNO 来自 Alpine 已签名的 v3.22 main/community APK。`libreoffice-common` 提供的 LibreLogo 注册表要求 Writer 组件，离线闭包同时包含 Calc、Writer，并提供 `soffice`、`py3.12:uno`。[Alpine 官方包清单](https://pkgs.alpinelinux.org/package/v3.22/community/x86_64/libreoffice-common)

V2 组合目标从受控的固定离线目录读取 APK/wheel。依赖目录参数、哈希和配套包见 [V2 本地验证与离线构建](../../docs/V2_LOCAL_VERIFICATION.md)。

The V2 combined build uses an approved pinned offline bundle. See the V2 build instructions.

在隔离 Alpine x86_64 环境中手工诊断时，可用系统 Python 3.12 从仓库根执行相同脚本。参数是全新的绝对目录。

```sh
P4_RUNTIME_DIR=/mounted/p4-runtime sh delivery/p1/prepare-runtime.sh /build-output/biore-runtime
```

根镜像从依赖准备阶段读取 `apk/`、`wheels/`、`SHA256SUMS`，以 Git 中锁定清单的 SHA-256 为预期值离线安装。P1 和 P4 各用独立 venv。准备脚本和安装脚本也可单独执行用于复查制品。

```sh
sh delivery/p1/install-runtime.sh /mounted/p1-runtime "$P1_RUNTIME_SHA256" /opt/p1-python
```

将仓库根与碧柔 `src` 加入 worker 的 `PYTHONPATH`，`BIORE_CONFIG_ROOT` 指向其配置目录。以最终业务用户执行以下冒烟，读回合成工作簿的公式值。生产 worker 用 `/opt/p1-python/bin/python -m uvicorn biore_daily_report.web.app:create_app --factory` 启动。真实日报口径和员工授权由 SIT 验收。

```sh
/opt/p1-python/bin/python delivery/p1/smoke-runtime.py
```

构建前的本地制品核验见[正式镜像就绪记录](../../../docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md)。

See the [formal image readiness report](../../../docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md) for host-side input verification.
