# P3 只读预览

本地候选提供 BAPE 基础售价调整、单品直降和 ANF/HCO 新品排序的差异预览。P3 根据员工有权查看的品牌、已整理的数据和本次提供的业务快照计算结果。Portal 入口和上海 SIT 的共用业务容器接入待后续验证。接口详情及可用样例见 [P3 只读预览 V1](docs/API_CONTRACT.md)。

## 本地运行

在仓库根目录使用 Python 3.12 标准库。

```powershell
py -3.12 -m unittest discover -s p3/tests -v
py -3.12 -m p3 --port 8733
```

本地命令仅监听 `127.0.0.1`，健康检查路径为 `/api/p3/v1/health`。本地启动默认关闭员工预览请求。通过测试中的合成 Core 权限回执执行两条预览正向链路和错品牌拒绝。

## 共用应用接入

根据 ADR-022，源码留在共用功能仓的 `p3/` 目录，后续由已批准的同源入口转发 `/api/p3/v1`。使用 `p3.api.create_application_from_environment` 时同时配置 `OPS_P3_CORE_ORIGIN` 和 `OPS_P3_PUBLIC_ORIGIN`，生产 Origin 使用 HTTPS。授权适配器只向固定 Core 权限端点转发员工会话。两项 Core 应用注册、品牌开通和员工 `view` 权限，连同合成联调，要在入口启用前读回核对。

预览仅用单次请求的内存数据。后续如需保留原表、快照文件、任务或结果，需接入 ADR-023 的 Core 持久化。
