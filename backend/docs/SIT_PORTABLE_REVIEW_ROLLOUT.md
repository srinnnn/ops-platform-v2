# 上海 SIT 可携带复核授权滚动切换

本页只保留旧部署的核查入口。公共镜像不包含试点工具包，不应用旧版启用参数。旧版记录不构成本次部署许可、数据库迁移证明或员工实测回执。

[历史兼容发布与授权切换](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/backend/docs/SIT_PORTABLE_REVIEW_ROLLOUT.md#L3-L19)关联原镜像、数据库指纹、迁移账本及受控授权窗口。

## 中途失败与恢复

先读回提交状态、各副本版本、存储文件摘要和已登记范围。状态不明时停止切换，不得重发启用请求或清理租约。回退还须核实原镜像能识别现有迁移和授权登记。详见[原恢复条件](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/backend/docs/SIT_PORTABLE_REVIEW_ROLLOUT.md#L20-L23)。

## 本地证据与环境边界

[原本机核验记录](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/backend/docs/SIT_PORTABLE_REVIEW_ROLLOUT.md#L24-L34)和[旧工作区续登记记录](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/backend/docs/SIT_PORTABLE_REVIEW_ROLLOUT.md#L35-L59)保留当时的验证范围。当前版本仍须独立核验，旧结果不能用于证明新环境已开通。
