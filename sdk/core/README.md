# 中台浏览器 SDK

`@ops-platform/core-sdk` 0.1.0 供已登录中台的浏览器页面使用。包内含 ESM 源码和 TypeScript 声明，运行时零依赖。需使用现代浏览器和现有中台 HTTPS 同源入口。登录、退出和重新认证由宿主页面完成。

在包目录执行 `npm pack` 后，可在使用方项目安装生成的本地包，例如 `npm install ./ops-platform-core-sdk-0.1.0.tgz`。无需发布到注册表。

## 读取本人工作范围

```js
import { createCoreClient, CoreError } from '@ops-platform/core-sdk';

const core = await createCoreClient();
const { items } = await core.brands();
const first = items[0];
if (first) {
  const scope = { brand_id: first.brand_id };
  const access = await core.permissions(scope);
  const tasks = await core.tasks({ ...scope, include_counts: true });
  // 使用 access.permissions 中的模块、应用和操作组合判断入口是否可见。
  // 需要下一页时保留筛选条件，不再请求计数。
  if (tasks.next_cursor) await core.tasks({ ...scope, cursor: tasks.next_cursor });
}
```

实例绑定创建时的员工。所有方法最后一个参数均可传 `AbortSignal`。切换登录员工或权限变化时，取消在途请求、清空旧数据，重新创建实例。列表按页返回，`next_cursor` 为 `null` 时结束。

服务端对每个请求核权。SDK 在请求前和读完响应后比对同源会话标记，读取权限、任务、文件等结果后还会重新核对当前员工。期间标记改变或消失时，SDK 会丢弃迟到的结果。只读环境若始终没有可读标记，仍可依靠服务端员工身份核对，但无法仅凭浏览器识别最后一次身份查询在途时的会话切换。写入必须有有效防伪值。

| 工作 | 方法和约束 |
| --- | --- |
| 身份和授权 | `employee` 是最初身份快照，`me()` 重新读取。通过 `brands`、`applications`、`permissions` 查可见范围。按应用查权限时同时传模块。 |
| 组织和成员 | 超管可用 `employees`、`roles`、`openings`、`brandMembership`、`moduleMemberships`、`grants`。根据 `effective` 核对成员当前是否有效。 |
| 本人任务 | `tasks`、`task`、`taskName`、`renameTask` 使用执行编号 `execution_id` 定位单次执行。列表按任务展示。业务结果须核对详情的 `source_state`、`business_state` 和证据，不能从执行完成推断。 |
| 文件 | `uploadFile` 按归属上传并用 `fileMetadata` 读回版本和摘要。启用上传回执的环境必须提供 `operationId`。只有明确未启用上传回执的环境才省略该字段，禁止失败后切换模式。 |
| 下载 | `downloadFile({file_id, brand_id, reason}, {idempotencyKey})` 申请本人短期授权，核对文件号和期限后返回完整 `Blob`。保留原幂等键不会延长授权。 |
| 审计 | 超管用 `auditEvents` 分页读取。时间筛选用带时区的 `occurred_from` 与 `occurred_to`，左闭右开，最长 31 天。筛选状态时同时指定时间。 |
| 提醒 | `notificationSelf` 查询本人绑定，`notification` 读取设置，`notificationHistory` 查投递。仅在本人明确选择提醒后调用 `setSelfReminder(executionId, {remind_at}, keys)`。时间为带时区的 RFC 3339 字符串，省略时间表示立即提醒。仅使用服务端核实的本人接收人，保存成功不代表送达。 |
| 回执 | `operations()` 查未处理记录，`operations({view: 'recent'})` 查近期终态，`operation(operationId)` 查原操作。 |

## 安全写入和恢复

改名与本人提醒需要已启用的操作回执。每个新动作在首次提交前分别生成并保存 `operationId` 和 `idempotencyKey`，建议使用两个 `crypto.randomUUID()`。宿主须把原编号与员工、目标对象、请求内容一起关联，跨页面恢复时沿用。SDK 不存储凭据，不生成替换编号。

```js
// 仅供已确认的新动作调用。keys 由宿主预先保存。
async function rename(executionId, title, keys) {
  try {
    const task = await core.renameTask(executionId, title, keys);
    return { task };
  } catch (error) {
    if (!(error instanceof CoreError) || error.outcome !== 'UNKNOWN') throw error;
    return { receipt: await core.operation(keys.operationId) };
  }
}
```

受保护写入会先读取待处理记录和原回执。只有原回执明确不存在且当前员工匹配时才发起请求。服务端提交后核对对象和版本，再执行 `OBJECT_VERIFIED`。遇到 202、断网、写入中断、结果缺失或回读不一致时保留原操作，禁止自动重发。单实例拒绝重复使用已提交的编号。跨实例由宿主保存的原记录和服务端幂等、回执约束共同保护。

恢复时只查询原回执。仍为 `PENDING` 或 `UNKNOWN`，或原回执暂时不可读时，保留原单继续核对。`COMMITTED` 需核对原对象，未确认记录可回中台“我的操作”处理。只有明确 `NOT_APPLIED` 后再由用户决定是否重新发起。未启用回执的上传若结果不明，先核对文件记录。

## 契约来源

调用路径固定在 `/api/core/v1`。沿用中台 OpenAPI、服务端接口契约和工作台的 `api/http.js`、`api/core.ts`、`api/management.ts`、`api/operations.ts`、`api/taskNotifications.ts` 及文件读写流程。使用同源会话、写请求防伪校验和禁止重定向的传输策略。登录失效派发 `portal-auth-expired`，确认维护状态时派发 `portal-maintenance`。错误只提供受限代码、请求编号、结果状态和可重试标记，标记本身不触发重试。

包不包含后台服务身份、任意网络请求、权限变更、业务派发或向任意接收人发消息的入口。
