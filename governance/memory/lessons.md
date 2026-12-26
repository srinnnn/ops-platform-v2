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
| L-005 | 2026-12-26 | 复用既有 `application_id` 的品牌前端在途恢复、详情展示、一键复制与原表下载完整性校验必须兼容真实历史库旧契约记录（如 `af-hco-review-v1` 的 `INCOMPLETE + browser_job.COMPLETED`、老草稿/桌面端残留、`result` 与 `review_result` 共存及 `file_archive.inputs.files` 元数据） | 已固化 | `tests/acceptance/test_req_20261226_02_af_hco_sit_compat.py` |
| L-006 | 2026-12-26 | 嵌入浅色 Portal 的品牌 CSS 严禁直接使用 `@media (prefers-color-scheme: dark)` 脱离宿主主题覆写 `--dw-*` 变量，必须默认继承宿主主题令牌并仅按宿主主题标记切换深色样式 | 已固化 | `tests/acceptance/test_req_20261226_02_af_hco_sit_compat.py` |
| L-007 | 2026-12-26 | 员工在 180 天保留期内下载历史旧契约或超 7 天任务原表必须优先走 Core 员工文件下载接口（`POST /api/core/v1/files/{file_id}/access-authorizations` + `GET /api/core/v1/files/{file_id}/content`，每次使用新 `Idempotency-Key` 并核验大小与 SHA-256），不可依赖受 7 天 `serviceTaskBinding` 与新契约准入限制的 P4 `/tasks/{id}/original` 服务代理接口 | 已固化 | `tests/acceptance/test_req_20261226_03_af_hco_original_download.py` |
| L-008 | 2026-12-26 | Chrome MV3 扩展绑定外部业务站点标签页时，不可仅 `tabs.find()` 盲选第一个匹配页签，须跳过 `discarded` 休眠页签并逐个发送轻量就绪探测跳过安装/更新前未刷新注入的旧页签，全部未就绪时给出明确的刷新页面提示 | 已固化 | `tests/acceptance/test_req_20261226_05_af_hco_multitab.py` |
| L-009 | 2026-12-26 | `EmployeeWorkspace` 60 秒后台权限轮询返回完全相同的品牌/应用/授权快照时，不得无条件生成新 `accessSnapshot` 对象引用，否则会触发 `TaskLaunch` 重置并卸载正在填单或执行中的 `<LaunchPanel>` | 已固化 | `frontend/frontend/src/workspace/EmployeeWorkspace.tsx`、`tests/acceptance/test_req_20261226_10_workspace_access_snapshot_stability.py` |
| L-010 | 2026-12-26 | 浏览器前端生成需经 Core `issued.After(now())` 严格校验的派发时间（如 `dispatch_issued_at`）时，不可直接使用本机 `new Date().toISOString()`，必须按同源响应 HTTP `Date` 头对齐服务端时钟并预留安全余量，避免员工 PC 时钟偏快触发 `409 EXECUTION_EXPIRED` | 已固化 | `frontend/frontend/src/brands/af-hco/api.ts`、`tests/acceptance/test_req_20261226_11_af_hco_server_clock.py` |
