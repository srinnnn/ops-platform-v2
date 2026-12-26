# 项目教训清单（活跃上限 30 条）

> 收录规则：只收二审打回、验收测试变更、上线后暴露缺陷、钱陈的明确决定。
> 每条必须标记 `待固化` 或 `已固化（附测试/检查链接）`；固化进自动化测试或门禁后及时归档。
> Gemini 二审时逐条核对；Codex 施工前先读本清单。

| 编号 | 日期 | 教训内容 | 状态 | 固化位置 / 依据 |
| :--- | :--- | :--- | :--- | :--- |
| L-001 | 2026-12-23 | 结果不明时，不得凭超时或本地缺记录就清锁、解锁或重发；保留原单，证据不足按失败处理 | 待固化 | 核价原单恢复原则 |
| L-002 | 2026-12-25 | 禁止把大体积静态证据包或运行回执 JSON 提交进代码树；证据留在 CI 产物与 PR 记录中 | 待固化 | 钱陈 2026-12-25 决定 |
| L-003 | 2026-12-25 | 合并锁定目录提交时严禁 `rebase`，避免破坏测试/治理机器人加密签名；分叉时用 `git pull --no-rebase` | 已固化 | `scripts/dual_ai/check_locked_paths.py` |
| L-004 | 2026-12-25 | Chrome MV3 调用 `chrome.permissions.request()` 必须在扩展页面用户点击同步栈内发起（先缓存已核实的白名单 `origins` 再直调），不可先 `await runtime.sendMessage` 转发至后台 service worker，否则真实浏览器报非用户手势错误 | 已固化 | `sdk/plugin/site-access.mjs`、`tests/acceptance/test_req_20261225_05_plugin_sdk_assembly.py` |
| L-009 | 2026-12-26 | `EmployeeWorkspace` 60 秒后台权限轮询返回完全相同的品牌/应用/授权快照时，不得无条件生成新 `accessSnapshot` 对象引用，否则会触发 `TaskLaunch` 重置并卸载正在填单或执行中的 `<LaunchPanel>` | 已固化 | `frontend/frontend/src/workspace/EmployeeWorkspace.tsx`、`tests/acceptance/test_req_20261226_10_workspace_access_snapshot_stability.py` |
