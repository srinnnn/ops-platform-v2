# RITUALS 双渠道核价

项目 `rituals-price-audit` 使用浏览器插件采集小程序和微信小店数据。核价结果、原单恢复和文件回执沿用 P4 原有校验。

## 独立启动

使用现有 P4 服务环境，Python 导入路径包含仓库根目录和 `functions`。由 ASGI 进程以工厂模式加载 `brands.rituals.entry:create_app`，启用应用生命周期管理，沿用单进程、禁用代理头的设置。

仅限 `ENV_ORIGIN=sit`。`OPS_FIRST_PILOTS_CONFIG_JSON` 只接收 `public_origin`、`biore_archive_core_origin` 和 `review_pilots`。两个地址须使用 HTTPS。清单仅登记 `sit-rituals-review` 的 `price` 业务，两个渠道的实际店铺按[原有范围](../../functions/p4/rituals_enrollment.py)分别配置。

服务、工作区和停止签名使用环境分别注入的独立凭据。`OPS_P4_STOP_PROOF_TRUST_JSON` 只能引用本项目的 `OPS_P4_RITUALS_STOP_PROOF_SECRET`。配置不符或缺少 PDF、采集、核价组件时拒绝启动。

## 验证范围

供页面接入的 `access.mjs` 通过宿主提供的 `@ops-platform/core-sdk` 0.1.0 只读核对原单。实际归属由服务端确认。本轮未接入正式页面。

当前仓库缺少 8 个必要组件，单独检出无法启动完整服务。`test_entry.py` 检查配置拒绝、双渠道核价和资源释放。完整服务测试只在具备原件时执行，缺件时明确跳过。`access.test.mjs` 检查通过公共 SDK 读取原单。仓外原件仅用于本机对照，真实店铺、任务和回执须在 SIT 另行验收。
