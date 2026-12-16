# 主线稳定性问题清单 / Main stability review

2026-12-16 · [main 418a6a6f](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/docs/PLATFORM.md) · 5 项缺陷、1 项待量化风险。优先级为审核建议。全部待主线复验。

范围为运营提交 P4 复查、员工机换人、定时任务和管理中心查询。本记录只登记问题，未修改业务代码、安装包或环境。隔离复现使用主线函数和模拟依赖，未进行真实店铺、Windows 安装或 SIT 验收。

## BUG-01 · P1 · BAPE 预览与提交文件可能错位 / Stale workbook preview

- 复现：选择 A.xlsx 发起预览，响应返回前改选同名工作表但列顺序不同的 B.xlsx，再让 A 的响应返回。隔离复现中预览来自 A，提交表单包含 B。未验证真实核价结果。
- 依据：[前端预览与提交](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/frontend/frontend/src/workspace/PilotReview.tsx#L164-L190)、[文件选择](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/frontend/frontend/src/workspace/PilotReview.tsx#L248-L255)、[服务端预览摘要与建批](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/functions/p4/bape_routes.py#L51-L98)。
- [ ] 换表或换店后丢弃旧响应，提交前核对当前文件摘要、店铺与映射。覆盖慢响应、同名文件和正常提交，错位时建批请求数为零。复核 #56 的覆盖范围。

## BUG-02 · P1 · BAPE 修正无效映射后仍被拦截 / Rejected submission blocks correction

- 复现：将编码列和目标价列都填 1。后端参数校验拒绝，模拟接口返回 422。将目标价改为 2，后端参数校验通过，但前端仍提示已有提交待核对。两次尝试合计仅发出一次创建请求。页面“开始新任务”清除的 sessionStorage 与提交记录使用的 localStorage 不同。
- 依据：[提交记录](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/frontend/frontend/src/workspace/reviewTaskSubmission.ts#L53-L70)、[开始新任务](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/frontend/frontend/src/workspace/PilotReview.tsx#L259-L262)、[建批前拒绝](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/functions/p4/bape_routes.py#L81-L95)。
- [ ] 对确认未建批的参数拒绝，仅释放匹配的本次提交记录。修正后可重试且只创建一个任务。超时、未知结果和已创建任务须保留原幂等键并核对原任务。覆盖刷新、跨标签页及共用提交流程的 Rapido、Columbia，后两者影响待确认。

## BUG-03 · P1 · 换人后残留上一位员工的任务状态 / Stale state after rebinding

- 复现：员工 A 完成任务，保留面板并模拟连续领取失败，再重新绑定员工 B。隔离测试中重置后失败计数仍为 3，B 首次空闲轮询返回 A 的结束提示。面板编号残留为静态发现，需实机验证。未发现跨员工下载的证据。
- 依据：[重置](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/employee-agent/sit_window.py#L211-L221)、[空闲提示](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/employee-agent/sit_window.py#L265-L280)、[任务面板](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/employee-agent/review_window.py#L268-L295)。
- [ ] 成功换人后清除旧编号、品牌、提示、计数和历史入口上下文，保留防重放记录。运行中或停止未确认时仍禁止换人。复核 #54。

## BUG-04 · P2 · 停收失败与本机清除未分开反馈 / Unconfirmed stop acknowledgement

- 复现：令停止接收请求超时。隔离测试中客户端继续调用本机重置，成功分支显示连接已解除。Core 的停收接口只更新在线状态，不能证明服务器已撤销设备绑定。
- 依据：[异常处理](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/employee-agent/sit_window.py#L211-L221)、[界面反馈](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/employee-agent/sit_window.py#L353-L359)、[Core 停收](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/review_starts.go#L246-L266)。
- [ ] 分别显示本机清除、服务端停收和绑定撤销状态。覆盖成功、超时和本机清除失败，未确认时提供核对路径，不误报服务端撤销。

## BUG-05 · P2 · BAPE 定时详情停止轮询 / Scheduled detail polling stops

- 静态发现：详情返回 SCHEDULED 时不在轮询集合内。保持页面打开，观察到期后能否自动更新。影响详情展示，未证明调度器漏执行。
- 依据：[状态集合](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/frontend/frontend/src/workspace/PilotReview.tsx#L23-L27)、[详情轮询](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/frontend/frontend/src/workspace/PilotReview.tsx#L127-L143)。
- [ ] 模拟 SCHEDULED → QUEUED → RUNNING → COMPLETED，验证无需手动刷新、终态停轮询、切换任务不串数据。复核 #56。

## RISK-01 · 待量化 · 管理中心复查查询 / Review query scaling

- [Core 查询](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/review_collection_read.go#L91-L140)先读取工作区摘要，在内存筛选范围并按任务查询关联记录，[列表](https://github.com/srinnnn/ops-platform-v2/blob/418a6a6f798f660332abe8a5819027f0a8039992/backend/internal/core/review_collection_read.go#L192-L204)随后分页。尚无压测数据。
- [ ] 固定目标品牌任务量，分批增加其他品牌历史数据，记录列表、详情和汇总的 SQL 次数、读取行数、P95 延迟与内存。评估数据库过滤及批量读取，回归权限隔离、游标、统计和回执一致性。

## 跟踪 / Follow-up

修复后逐项记录 PR、合并提交、回归结果和环境。候选分支改动不计为主线已修复。合并本文档不关闭缺陷。

This document tracks five defects and one unmeasured performance risk. Record the fixing PR, merged revision and regression evidence for each item. No runtime or deployment changes are included.
