# P0 员工机长期绑定、跨天定时执行与失败恢复 / Device and scheduled task lifecycle

2026-12-16 · 方案草稿 · main `418a6a6f798f660332abe8a5819027f0a8039992` · `codex/p0-device-scheduled-recovery-1216`

## 目标与范围

运营首次登录确认本人电脑后，可安排次日的员工机任务。网页会话自然到期后，已获授权的计划仍能在指定电脑执行。异常结束后，运营能看到失败原因、店铺是否释放和电脑能否接单。

本 PR 统一登记方案和验收条件，仅修改任务卡。当前聚焦 P4 员工机，先验 AF/HCO 跨天执行与 BAPE 失败恢复。能力供后续日报、周报复用，未承诺这些业务已经接入。未授权修改 UAC 策略、延长现有授权、操作真实任务、解锁、对外通知或部署。实施前核对公司对长期设备登记、后台委托和注销的要求。实施时同步[平台架构](../../../docs/PLATFORM.md)、接口契约、客户端说明和[管理中心清单](../../../docs/ADMIN-COVERAGE.md)。

## 主线依据 / Baseline

- [设备登记与原会话核验](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/employee_device_bindings.go#L166-L205)将设备到期时间设为原登录到期时间，同时检查原会话。只刷新网页或只延长某一个时间字段均不足以支持跨天。
- [指定电脑](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/review_starts.go#L179-L198)按登录、设备、执行等期限取最早值，无法覆盖计划时间时返回 REVIEW_START_OUTSIDE_LOGIN。[到点入队](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/review_schedules.go#L234-L263)和[设备领取](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/review_starts.go#L268-L313)分别核验。计划登记、入队、实际启动需要分别读回。
- [异常收尾](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/automation.go#L1022-L1060)依赖清理确认。租约到期不能证明旧浏览器已经停止。#57 记录的 BAPE 现场故障与本方案共用恢复验收。

## 统一方案 / Proposed design

| 职责 | 建议行为 |
|---|---|
| Portal 与 UAC | 首次登记、换人、敏感操作由本人登录确认。创建计划时明确品牌、店铺、应用、操作、执行时间、指定设备和允许补执行的截止时间。区分关闭网页、自然过期、主动退出与管理员撤权。主动退出按公司策略处理，未获后台委托许可时暂停并提示重新确认。 |
| Core 设备登记 | 保存可撤销的员工与设备关系及代次，独立于浏览器会话，按政策复核。设备登记本身不授予业务权限。停用、解绑、换人或撤权时拒绝相应续期或任务，旧设备代次不能继承新身份。 |
| Windows 客户端 | 设备凭证由当前 Windows 用户的受保护存储保管。建议短期访问凭据 15–30 分钟，具体值待策略确认。后台轮换、断网退避、重启恢复。并发续期或响应丢失时核对原轮换结果。兼容升级保留登记，异常明确区分离线、需重新认证、已撤销、版本不兼容和执行隔离。 |
| Core 计划与执行 | 复用现有调度、幂等、租约和回执。保存有限期、可撤销的单任务委托，到点和领取时复核员工状态、当前权限、原表、设备代次及店铺范围，再发短期执行授权。续租时复核撤权。禁止复制 UAC 会话或用常驻设备身份直接执行任意业务。 |
| 商家登录 | 仅在员工机使用商家会话。需要本人登录时保留窗口并提示，验证店铺后继续同一任务。中台不保存商家密码或 Cookie。 |

### 到点、补执行和失败收尾

1. 创建时同时展示计划登记和指定电脑授权结果。授权未完成的计划明确标为待确认，保留原单补办入口。不得显示已准备自动执行。
2. 到点时关机、休眠或断网，显示等待原电脑和截止时间，不提前占店。仅在明确允许补执行、未过截止时间、授权仍有效且确认未启动时接续一次。超过时限记录错过原因。无补执行授权时不自动补跑，不改派其他电脑。
3. 执行结果不明时先核对原执行、商家操作和回执，不重新发起导出。已确认安全失败时由 #57 的统一收尾路径释放店铺和执行资源，恢复员工机接单。禁止单纯因超时释放。
4. 自动恢复失败时，按 #57 在任务详情和管理中心提供授权强制解锁。确认范围和影响后隔离旧执行，拒绝迟到的续租、结果和清理请求。离线设备重连时只清理旧任务，不能误停新单。不能确认旧操作已隔离时禁止并行操作同店。
5. 老客户端和旧计划保留原期限，不静默升级为长期授权。按能力协商启用新流程，必要时本人重新确认。回退时停止新委托签发，保留原任务、撤销记录和审计，禁止重复派发。

### 管理中心与分工

- Core 记录登记、续期、撤权、计划到期、派发、实际启动、错过、清理和解锁事件。Portal 分开显示绑定、在线、授权、商家登录、店铺占用和执行状态。按计划实例与执行编号关联，重放不重复计数。按计划时间统计应执行量、按时启动、补执行与错过，按恢复事件区分自动和人工。未接入来源显示未知，不能填零。
- 记录操作人、时间、失败阶段、原因和恢复结果。按本人和管理权限过滤，设备标识脱敏，禁止记录原始凭据。若启用已有通知，按原授权范围去重提醒。
- 本卡跟踪公共身份、计划授权和整体联验。#57 负责失败收尾、人工恢复与同店复验，#54 负责升级与绑定交互，#56 核对新增品牌适配，#58 回归换人及定时状态展示。复用各卡证据，不重复实现解锁接口。

## 验收节点 / Acceptance

当前业务验收 0/7。下列节点均未执行。后续逐项记录固定提交、客户端版本、脱敏回执及管理中心读回证据。

| 编号 | 可观察结果 | 环境 | 状态 |
|---|---|---|---|
| A1 | 本人首次绑定，凭据轮换、响应丢失、Windows 重启及兼容升级后保留登记，其他 Windows 用户不能继承 | 合成 + Windows | TODO |
| A2 | AF/HCO 前一日指定电脑，关闭网页并跨过原中台会话到期时间，次日无需重新绑定或打开网页，原机实际启动一次并回传 | 上海 SIT | TODO |
| A3 | 到点离线，分别验证窗口内补跑一次、超期不补跑、未授权不补跑，均不误占店 | 合成 + SIT | TODO |
| A4 | 注销策略、停用、解绑、换人、撤权及设备代次变化按预期阻断，旧凭据和旧授权不能恢复权限 | 合成 + SIT | TODO |
| A5 | 商家登录失效时可等待本人，核实同店后原单继续。BAPE 导出前失败自动收尾，同店同机下一单实际启动 | 上海 SIT | TODO |
| A6 | 断线、回执未知、人工解锁、旧结果迟到和重复点击不重跑、不串单，在线与重连分别确认恢复 | 合成 + SIT | TODO |
| A7 | 原任务、管理中心和员工机状态一致，审计和统计可核对，旧版本混用及回退均保留原授权边界 | 合成 + SIT | TODO |

## English summary

This proposal separates revocable device enrollment, short-lived credentials and task-specific delegation from the interactive web session. Verify current permissions at dispatch and pickup. Allow catch-up only within an approved window for work confirmed not to have started. Reconcile uncertain execution through #57. Acceptance requires a real next-day start after web session expiry and a subsequent same-store run on the same computer after safe recovery. No runtime changes or SIT actions are included.
