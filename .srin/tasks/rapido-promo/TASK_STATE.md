<!-- srin:execution:v1 -->
## rapido-promo · 独立分支制定 RAPIDO 促销复查规划，开发本地 P3 配置预检和可供 P4 引用的版本化标准，保持商家零写入

验收 4/4（100%） · 已用 44分00秒
- scope · 核实分支、SOP、商家只读取数与中台架构，独立核对并固定范围 · 主控 · 已验 · 4分41秒 · 0fe6dd6
- plan · 核对 P3 配置至 P4 复查规划及证据 · 规划与主控 · 已验 · 8分17秒 · 4d99888ad81624913eb92eb1a64c6554cf199963
- build · 开发 P3 促销配置、预检与标准输出 · 主控 · 已验 · 26分46秒 · 9549b203f05521f528a26c3ba8643ec39a195905
- verify · 本地联调、回归和独立复核，明确未开放项 · 主控 · 已验 · 12分33秒 · 9549b203f05521f528a26c3ba8643ec39a195905
已登记全部证据。仍须按项目规则核实内容和授权。
~~~json
{"data":{"task":"rapido-promo","root":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan","goal":"独立分支制定 RAPIDO 促销复查规划，开发本地 P3 配置预检和可供 P4 引用的版本化标准，保持商家零写入","mode":"local","budget":null,"started":1797844961.603782,"steps":[{"id":"scope","title":"核实分支、SOP、商家只读取数与中台架构，独立核对并固定范围","owner":"主控","kind":"work","after":[],"minutes":10,"spent":280.991171836853,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\.srin\\tasks\\rapido-promo\\REQUIREMENTS.md","sha256":"65c6183c4ca3cb94a5bc419978c4551c2940f7aae497209fff7fddc225d6877e"},"version":"0fe6dd6"},{"id":"plan","title":"核对 P3 配置至 P4 复查规划及证据","owner":"规划与主控","kind":"work","after":["scope"],"minutes":12,"spent":496.35298204421997,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\docs\\RAPIDO_PROMOTION_REVIEW_PLAN.md","sha256":"249048b2efb271b1dc44a85f7554d696c425eb57f1f7ec05b324c14be69e5599"},"version":"4d99888ad81624913eb92eb1a64c6554cf199963"},{"id":"build","title":"开发 P3 促销配置、预检与标准输出","owner":"主控","kind":"work","after":["scope"],"minutes":52.91659202178319,"spent":1605.0243067741394,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-promo-20261221-1722\\build-proof.txt","sha256":"330a425088dac2d6ff4c53596c9c1a002da75d3e742b19c741b992fbb4123ff4"},"version":"9549b203f05521f528a26c3ba8643ec39a195905"},{"id":"verify","title":"本地联调、回归和独立复核，明确未开放项","owner":"主控","kind":"delivery","after":["plan","build"],"minutes":18,"spent":752.5684974193573,"running_at":null,"status":"verified","failures":0,"note":"仅本地候选。两类促销、原四类回归、独立复核和证据校验通过。一次本机拒绝原因未确认，不计作稳定性结论。","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-promo-20261221-1722\\receipt.json","sha256":"e122978b651a68f94ed82986f44b5754ac1b691c2f1461197781fae07800edaa"},"version":"9549b203f05521f528a26c3ba8643ec39a195905"}],"events":[{"at":1797844961.774711,"step":"scope","action":"start","note":""},{"at":1797845242.7658827,"step":"scope","action":"done","note":""},{"at":1797845242.9445937,"step":"scope","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\.srin\\tasks\\rapido-promo\\REQUIREMENTS.md","sha256":"65c6183c4ca3cb94a5bc419978c4551c2940f7aae497209fff7fddc225d6877e"},"version":"0fe6dd6"},{"at":1797845243.081311,"step":"plan","action":"start","note":""},{"at":1797845243.216072,"step":"build","action":"start","note":""},{"at":1797845302.8763635,"step":"plan","action":"adjust","note":"固定基线后规划和后端分工，主控负责工作台、商家证据与集成","owner":"规划与主控"},{"at":1797845739.434293,"step":"plan","action":"done","note":""},{"at":1797845739.6243145,"step":"plan","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\docs\\RAPIDO_PROMOTION_REVIEW_PLAN.md","sha256":"249048b2efb271b1dc44a85f7554d696c425eb57f1f7ec05b324c14be69e5599"},"version":"4d99888ad81624913eb92eb1a64c6554cf199963"},{"at":1797846378.2115934,"step":"build","action":"adjust","note":"独立复审发现跨标签取数丢输入，补同一范围内存恢复、撤权与工作台筛选回归","old_minutes":24,"remaining_minutes":34.0},{"at":1797846848.2403789,"step":"build","action":"done","note":""},{"at":1797846848.491682,"step":"build","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-promo-20261221-1722\\build-proof.txt","sha256":"330a425088dac2d6ff4c53596c9c1a002da75d3e742b19c741b992fbb4123ff4"},"version":"9549b203f05521f528a26c3ba8643ec39a195905"},{"at":1797846848.7154331,"step":"verify","action":"start","note":""},{"at":1797847601.2839305,"step":"verify","action":"done","note":""},{"at":1797847601.435594,"step":"verify","action":"verify","note":"仅本地候选。两类促销、原四类回归、独立复核和证据校验通过。一次本机拒绝原因未确认，不计作稳定性结论。","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-promo-20261221-1722\\receipt.json","sha256":"e122978b651a68f94ed82986f44b5754ac1b691c2f1461197781fae07800edaa"},"version":"9549b203f05521f528a26c3ba8643ec39a195905"}],"updated":1797847601.435594},"sha256":"c99f6c978f24ffced2af0b1d7c20f45b38e9aa10cea65b54f522a5a725652740"}
~~~
<!-- /srin:execution:v1 -->

## 本地任务卡 · RAPIDO 常规促销

负责人为本任务主控。钱陈确认沿用 P3 配置工作台和 P4 复查工作台，合并满减与满件折为「常规促销」，不删既有能力。本次仅在独立分支开发本机 P3 预览和[复查规划](../../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md)。实店经 Ego 只读核对 SOP 对应样例，不将样例设为本场标准。未开放线上权限、推送、部署、发消息或写商家。

- 起点为 origin/main `3fd819644573d304f83ffe723e23cd62a2c58d3a`，分支 `codex/rapido-review-plan`，独立树 `D:/AI_DEV/worktrees/ops-v2-rapido-review-plan`。需求基线 `0fe6dd6`，实现候选 `9549b203f05521f528a26c3ba8643ec39a195905`。设计依据见 UI.md、docs/design/approved-workspace-admin.html。本记录随候选留档，未改变产品内容。
- 在 RAPIDO 下通过已启用的 `p3-rapido-promotion` 的查看权进入。Portal 通过同源会话与防跨站校验，P3 经 Core 复核品牌、模块、本人及应用，内存处理档期、阶梯与货号。只返回带版本和摘要的标准草稿，无执行入口、持久化、迁移、任务、商家操作、通知或统计写入。输入变化或失去权限不得展示旧结果。无写入的预览可重新发起。详见 [P3 契约](../../../functions/p3/docs/API_CONTRACT.md)。
- 受控范围内的实店观察仅支持规划。确认店铺与品牌、满减和全部商品样本、排除项、特殊规则、执行授权、审批保存与 P4 实采比对待后续获准后逐项接入。当前 Core 私有权限查询在 `backend/internal/core/sit_business_callbacks.go` 的 P3 分支仅列排序和调价，真实接入前需核对登记和放行。回退本次只读候选无需改历史数据。规划列明今后保存版本、管理统计及回退的条件。

### 同版本实测与证据

本机证据位于 `D:/AI_DEV/artifacts/ops-platform-v2/rapido-promo-20261221-1722`。验收基线及版本由 baseline.json 和 fingerprint.txt 锁定，候选回执为 receipt.json，原始材料索引为 candidate.json。记录只计本机，不代表线上发布或实店业务验收。

| 对照 | 实际观测 | 证据文件 |
| --- | --- | --- |
| 规划 | 核对 SOP 五段说明和五张图、商家列表与翻页、查询、详情和指定商品。原四类复查逐项核归档、结果、管理详情与汇总共 4 项 | PLAN.json、candidate-regression.log |
| 入口 | 从配置工作台全部品牌选择 RAPIDO。桌面 1440 与模拟窄屏 392 各核对浅色与深色系统偏好，沿用工作台浅色。合成授权与关闭、跨品牌、无权限、无会话、防跨站拒绝分别验证 | overview.png、mobile-form.png、mobile-light.png、mobile-dark.png、ENTRY.json |
| 规则 | 满减三档指定货号，满件折两档全场。结束时间到秒，保留前导零，核对会员、每日不限时及六项开关。重复货号与重复档位均拒绝。另测 1.2 万个合成货号 | amount.png、discount.png、duplicate.png、bad-tier.png、RULE.json |
| 标准 | 四份本地成功预览响应均为草稿且写入数为零，复算两种摘要。重试内容一致，改名后变化。Ego 切换标签页恢复输入不恢复结果，改名后旧预览消失 | STANDARD.json、resumed.png、edited.png、*-http.json |

前端类型检查、构建通过，主包仍有体积提醒。前端 1290 项通过，历史专项工作站原有 12 项显式跳过。模拟工作台 12 项、P3 和 RAPIDO 相关服务 44 项、仓库脚本 109 项通过。治理和边界检查通过。原 P4 HTTP 测试写死的工具链路径缺失，进程内指向现有本机 Go 1.26.12，未改测试逻辑。P3 权限使用合成回执，原四类 P4 回归使用本地 Core 与合成业务数据。

一次本机窄屏满件折请求返回 403，未出现旧草稿，输入保留。同样输入再次请求两次均成功，原因未确认。保留 denied-discount-http.json、denied-mobile-dark.png 及成功回执，未把拒绝原因标为已修复。真实账号稳定性待获准环境验证。

### 独立核对

- 2026-12-21 17:24 左右，DeepSeek 需求核对，使用脱敏目标和已确认范围。提示「可用优惠券及其他五项禁用具体清单、版本标识/引用规则、品牌特例核验边界、只读隔离证据」。已逐一纳入基线、规划及验收。Gemini 方案核对采纳标准与实采分离及版本固定，未将示例档位设成恒定规则。Qwen 未取得可用回执，不计为复审。
- 本地独立技术复审首轮发现切换标签页会丢输入。修复后按员工、权限版本、品牌和工作台隔离临时输入，补撤权、换人、迟到请求测试。第二轮技术复核与独立黑盒产品走查通过，绑定同一候选，原文见 technical-original.json、product-original.json。普通建议为错误提示贴近字段、统一必填标记。
- 2026-12-21 18:01 至 18:06，DeepSeek 交付核对。仅分享 9549b20 的已确认范围和脱敏实测摘要，未发送内部代码、地址、真实数据、截图或登录材料。首次指出原四类保留和一次 403 缺直接证据。补充原地切换、四类逐项断言、固定对象及同版本合成回执摘要后，反馈「未发现明确版本不符」「只读预览200/DRAFT/写入0、原四类复查与同版测试有记录，规划为后续」「无阻断」。顾问未直接读取本机原件，不能单靠摘要确定 403 原因或拒绝时的展示。主控回看两种宽度的拒绝记录和实操图，均仅见错误提示，无旧标准。证据索引与原件摘要经本地独立复核。结论限本地规划与预览，403 成因、正式环境及持续稳定性不作已验结论。

本次独立分支保留供后续接入。若另行安排实店开发，先核授权与店铺归属，完成标准确认和版本留档，再让 P4 按已确认版本独立复查。未发起任何线上操作。
