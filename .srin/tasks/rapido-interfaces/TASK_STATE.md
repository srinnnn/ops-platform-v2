<!-- srin:execution:v1 -->
## rapido-interfaces · 在原独立分支推进 RAPIDO 标准确认与按版本复查、商家配置接口验证和本地只读联调，不写实店

验收 4/4（100%） · 已用 52分16秒
- scope · 核验商家接口、业务边界及独立验收标准 · 主控 · 已验 · 5分41秒 · 5bb0db5c17d1cea2e5bc6837b8c0684dd22ca869
- service · 本地标准版本与独立复查接口及保护测试 · 主控及模块开发 · 已验 · 28分12秒 · 97c69b80b3d91e22aa62561b962b40d29714f703
- entry · 原工作台接入和配置接口适配 · 主控 · 已验 · 28分12秒 · 97c69b80b3d91e22aa62561b962b40d29714f703
- verify · 实操、回归及独立复核 · 主控 · 已验 · 18分23秒 · 97c69b80b3d91e22aa62561b962b40d29714f703
已登记全部证据。仍须按项目规则核实内容和授权。
~~~json
{"data":{"task":"rapido-interfaces","root":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan","goal":"在原独立分支推进 RAPIDO 标准确认与按版本复查、商家配置接口验证和本地只读联调，不写实店","mode":"local","budget":null,"started":1797847832.1837673,"steps":[{"id":"scope","title":"核验商家接口、业务边界及独立验收标准","owner":"主控","kind":"work","after":[],"minutes":10,"spent":340.13128328323364,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\.srin\\tasks\\rapido-interfaces\\REQUIREMENTS.md","sha256":"e4662cd85ecc470beb6b2cc6f9ffbcd87413dd1126f30cf19fa1f97ab6a97741"},"version":"5bb0db5c17d1cea2e5bc6837b8c0684dd22ca869"},{"id":"service","title":"本地标准版本与独立复查接口及保护测试","owner":"主控及模块开发","kind":"work","after":["scope"],"minutes":34.7206386089325,"spent":1691.302440404892,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-interfaces-20261221-1810\\regression-go.log","sha256":"7f1d012373fde328c3bd24913a0d2a7abe1266deb02cbe14197dbcc9400751d2"},"version":"97c69b80b3d91e22aa62561b962b40d29714f703"},{"id":"entry","title":"原工作台接入和配置接口适配","owner":"主控","kind":"work","after":["scope"],"minutes":34.72477509180705,"spent":1691.468139886856,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-interfaces-20261221-1810\\fixture.log","sha256":"d11e29ce3d473c20617b1534109024f40bb2e502bedd2a404f359e5c72618257"},"version":"97c69b80b3d91e22aa62561b962b40d29714f703"},{"id":"verify","title":"实操、回归及独立复核","owner":"主控","kind":"delivery","after":["service","entry"],"minutes":20,"spent":1102.9037806987762,"running_at":null,"status":"verified","failures":0,"note":"本地模拟范围，补充原件见 supplement.json","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-interfaces-20261221-1810\\receipt.json","sha256":"d7907a79eed092ad253e6a8567764a811b1c5156efad8dddd4a278f93100ad75"},"version":"97c69b80b3d91e22aa62561b962b40d29714f703"}],"events":[{"at":1797847832.3783815,"step":"scope","action":"start","note":""},{"at":1797848172.5096648,"step":"scope","action":"done","note":""},{"at":1797848172.6594307,"step":"scope","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\.srin\\tasks\\rapido-interfaces\\REQUIREMENTS.md","sha256":"e4662cd85ecc470beb6b2cc6f9ffbcd87413dd1126f30cf19fa1f97ab6a97741"},"version":"5bb0db5c17d1cea2e5bc6837b8c0684dd22ca869"},{"at":1797848172.8271437,"step":"service","action":"start","note":""},{"at":1797848172.9945192,"step":"entry","action":"start","note":""},{"at":1797849716.0654602,"step":"service","action":"adjust","note":"初审复现五项已修复，增加同版回归和中断恢复实测","old_minutes":28,"remaining_minutes":9.0},{"at":1797849716.4810247,"step":"entry","action":"adjust","note":"初审复现五项已修复，增加同版回归和中断恢复实测","old_minutes":28,"remaining_minutes":9.0},{"at":1797849864.129584,"step":"service","action":"done","note":""},{"at":1797849864.3023093,"step":"service","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-interfaces-20261221-1810\\regression-go.log","sha256":"7f1d012373fde328c3bd24913a0d2a7abe1266deb02cbe14197dbcc9400751d2"},"version":"97c69b80b3d91e22aa62561b962b40d29714f703"},{"at":1797849864.4626591,"step":"entry","action":"done","note":""},{"at":1797849864.6277094,"step":"entry","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-interfaces-20261221-1810\\fixture.log","sha256":"d11e29ce3d473c20617b1534109024f40bb2e502bedd2a404f359e5c72618257"},"version":"97c69b80b3d91e22aa62561b962b40d29714f703"},{"at":1797849864.7983973,"step":"verify","action":"start","note":""},{"at":1797850967.702178,"step":"verify","action":"done","note":"五项候选证据、独立技术与产品核对完成，实店未接通"},{"at":1797850967.879182,"step":"verify","action":"verify","note":"本地模拟范围，补充原件见 supplement.json","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-interfaces-20261221-1810\\receipt.json","sha256":"d7907a79eed092ad253e6a8567764a811b1c5156efad8dddd4a278f93100ad75"},"version":"97c69b80b3d91e22aa62561b962b40d29714f703"}],"updated":1797850967.879182},"sha256":"481260afa6a4c4ba5bb053fc00b6ad582c187ad5462705b374aba3efb4585e39"}
~~~
<!-- /srin:execution:v1 -->

## RAPIDO 常规促销 · 本地联调结果

业务候选 `97c69b80b3d91e22aa62561b962b40d29714f703`，独立分支 `codex/rapido-review-plan`。需求基线 `5bb0db5`，内容指纹 `20100dfe`，独立复核对象 `2997495f`。只在本地生成验收回执，未在真实店铺校验、提交或调整活动，未改线上权限、推送或发布。

证据目录为 `D:/AI_DEV/artifacts/ops-platform-v2/rapido-interfaces-20261221-1810`。下表的相对文件名均相对于该目录。主证据 candidate.json、receipt.json，补充原件索引 supplement.json，测试 Core 与工作台资源摘要 build-proof.json。确认、模拟配置和复查只在测试服务本次运行期间有效。正式接入范围见[开发规划](../../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md)。

| 原要求 | 实测结果与适用范围 | 可复查原件 |
|---|---|---|
| 接口边界 | Ego 打开两种空白新建表单。固定减额、固定折扣、会员和六项优惠开关、预检字段已核。合成货号精确查询未命中。真实商家预检仅见脚本，未提交 | form-1.json、form-2.json、query.json |
| 先预览、确认后固定版本 | 两场三版均独立复算标准摘要。已有版本并发冲突、仅查看、绕过预览、审计失败、中途撤权均有拒绝或回滚证据。切后台重查原编号。另起隔离进程，重启后列表为空、旧详情 404 | version.png、version2.png、version-small.png、confirm1.json、confirm2.json、restart.json |
| 配置和独立读回 | 三档满减指定货号、两档满件折全场均使用模拟商城。预检失败不写，更新回执未知不重发。货号歧义时商家调用为零，唯一时双向逐项一致，再次歧义时待核对 | discount.png、invalid.png、mapping.json、fixture.log |
| 复查与历史 | 第 1 版首次一致。修改第 2 版再按第 1 版查，开始晚 1 秒、满 600 减 80 变减 90，缺 AB123、多 B009。重开后两条记录均在。另测 12000 货号缺页与恢复。商品未读全的页面证据采用同版隔离进程实测回执在本地页面回放，未进行实店故障演练 | compare-desktop.png、compare-narrow.png、difference.json、reopened.json、fault.json、injection-missing.png、injection-recovered.png |
| 原入口与兼容 | 配置工作台选品牌、预览、确认后跳转，复查选历史版。主动撤回合成员工权限时 403，页面清空结果，恢复后读回。该 403 未记录响应正文。旧四类业务合成 HTTP 回归通过 | entry.png、entry-p3-small.png、denied.png、restored.json、regression-go.log |

桌面与窄屏使用浏览器模拟，未测手机真机。392 至 1920 宽、两种系统偏好均沿用原浅色设计。1366 像素截图的页面宽度因浏览器缩放取整为 1367，另测视觉缩放 1、1.25、1.5。窄屏版本选择框时间末尾会截短，名称与版号可辨。旧阶段曾有一次原因未明的本地 403，本阶段主动撤权测试不能证明其已修复。

### 校验与独立复核

- 本机业务 138 项、工作台服务 22 项、前端 1294 项、仓库脚本 109 项通过。前端原历史专项 12 项固定跳过。类型检查、构建、项目边界和治理检查通过。业务测试通过进程内配置使用本机 Go 1.26.12，未修改项目固定的工具链路径。
- 测试 Core 新增 5 项、默认构建 RAPIDO 12 项通过。桥接入口在普通单测中跳过，另由工作台启动独立测试进程实测。裁剪模式 baseplatform 下旧任务路由单测期望 401 实得 503，变更前 5bb0db5 与候选均可复现，默认模式同项通过。见 legacy.log、go-default.log、go.log。未调整既有发布保护。
- 独立技术复审首轮发现未预览也能确认、请求中途撤权、切后台丢活动编号、连续两次保存回执丢失后重放旧版、编号变化误判一致。修复并增加防护后，第二轮核对实际改动与调用路径，独立重跑 16 项通过。独立产品走查核对原要求、规范、界面和回执。两项均通过，原文见 technical.json 和 product.json。缺数据的页面回放为产品走查后主控补测。
- 2026-12-21 18:12 左右，DeepSeek 需求核对。获准的脱敏目标与范围，未提供内部代码、地址、登录信息或真实业务数据。提示“不能假设接口可用、幂等、可回滚”“确认标准与商家配置天然等价”缺乏依据。已把版本、独立读回、缺证、撤权和历史核查纳入原始要求及验收基线。
- 2026-12-21 18:49 至 19:02，DeepSeek 交付核对。仅分享同一候选 97c69b8 的脱敏实测摘录和确认范围。综合答复不完整，未计入。改为逐项核实，针对重启清空、隔离、编号唯一、缺页恢复、页面显示及原入口操作补充同版本实测。顾问分项反馈“先预览零写再确认”“仅查看及未预览均拒绝，退出后无历史”“预检/写入/另读各一次”“歧义时映射非法且商家调用零次”“唯一时提交并双向读回一致”“缺失响应显示待核对/未取全且无误显成功”“四类本机业务逐项断言通过”。顾问未查看内部原件，主控按实际请求、页面记录和回执逐项复核。补核原入口的答复为“原工作台点击、预览、确认、读回及复查回执齐全，仅限本机合成”。窄屏的系统偏好为深色，所见页面仍采用原工作站浅色。核对结论仅适用于本地模拟流程，不代表正式环境、商家接入或发布已通过。
