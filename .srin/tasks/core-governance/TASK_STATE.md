# 中台治理第一批 · 工作分支核验记录

[原始要求](REQUIREMENTS.md) · [冻结条件](ACCEPTANCE.yaml) · [项目入口](../../../docs/CORE-GOVERNANCE.md) · [接口和消费者](../../../docs/SDK-INVENTORY.md)

- 本批分支为 `codex/core-governance`。基准 `7306631645d973796cc2326f08043a47438cc8da`。冻结条件摘要 `b1442a9040ba4003742672576c3a8d31762e7e2fe607e1b9fc1b67ff2322fad6`。
- 工作分支核对范围是中台规则、能力目录、增量和回执检查。未合入主线，未改 SDK、产品逻辑、权限、分支保护或公司流水线。缺证不放行，真实 SIT 待另行验收。
- 需求核对于 2026-12-23 16:55（北京时间）由 DeepSeek 根据脱敏目标独立评议。指出需固定清单来源、两个范围、反例基准、证据格式及缺项处理。已纳入上述冻结条件、[最低清单](../../../governance/core-catalog.json)和[执行说明](../../../docs/CORE-GOVERNANCE.md)。

## 当前状态

首次候选待同版回归和交付核对。预检已复现 AF/HCO 旧任务调用返回 404、RITUALS PDF 源码缺件。未把脚本测试或缺失的原件记为业务通过。
