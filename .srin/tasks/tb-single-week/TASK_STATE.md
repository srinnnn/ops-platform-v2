<!-- srin:execution:v1 -->
## tb-single-week · TB 单周两表完整分支开发，不合并、不部署

验收 6/8（75%） · 已用 83分15秒
剩余最长路径 review → delivery，按现有估时 67分39秒，未计未知等待。
- scope · 单周需求核对及冻结 · 主控 · 已验 · 0分01秒 · 7c2b88b
- source · 有数同周两张明细核验 · 主控 · 已验 · 54分13秒 · fb37e3eb-00b42828
- engine · 当周两份原生透视工作簿复算 · 主控 · 已验 · 40分38秒 · 75ed429-036624c
- app · 授权任务、字典、规则、历史与工作台 · 主控 · 已验 · 71分49秒 · 5655e4ba
- plugin · 统一插件采集与恢复 · 主控 · 已验 · 72分28秒 · 5655e4ba
- integration · 单周联调与旧功能回归 · 主控 · 已验 · 1分50秒 · 5655e4ba
- review · 独立产品、技术及交付核对 · 主控 · 受阻 · 7分22秒 · 本地代码、技术复审与隔离联调已核。实装插件连接真实工作台及授权员工的业务链路未验，交付核对待审。按仅分支要求不合并、不部署。
- delivery · 开发分支固定提交及交付 · 主控 · 待开始 · 0分00秒
提醒：review 受阻：本地代码、技术复审与隔离联调已核。实装插件连接真实工作台及授权员工的业务链路未验，交付核对待审。按仅分支要求不合并、不部署。。核实恢复条件，继续无关步骤。
~~~json
{"data":{"task":"tb-single-week","root":"D:\\AI_DEV\\worktrees\\ops-v2-tb-weekly-1222","goal":"TB 单周两表完整分支开发，不合并、不部署","mode":"local","budget":null,"started":1797906968.4984834,"steps":[{"id":"scope","title":"单周需求核对及冻结","owner":"主控","kind":"work","after":[],"minutes":15,"spent":0.49516749382019043,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\single.lock","sha256":"7c92ffbc38fb32627b09f6b3ef04f96689243472c0f42de3726e03da6aa3b0e9"},"version":"7c2b88b"},{"id":"source","title":"有数同周两张明细核验","owner":"主控","kind":"work","after":[],"minutes":90,"spent":3252.364557504654,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\source-check.json","sha256":"c8223d759090e549d7f5c56e2888bcc2fc3c02d843d1bdbb7e5f800d7e9e8947"},"version":"fb37e3eb-00b42828"},{"id":"engine","title":"当周两份原生透视工作簿复算","owner":"主控","kind":"work","after":["scope"],"minutes":100,"spent":2437.523127555847,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\engine-check.txt","sha256":"e9accb1b9ce586a483069b47ffc16b6eb231f52c4580f15428dd9dc9ba47a297"},"version":"75ed429-036624c"},{"id":"app","title":"授权任务、字典、规则、历史与工作台","owner":"主控","kind":"work","after":["scope"],"minutes":160,"spent":4308.789698839188,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\portal-focus.log","sha256":"d97a525bd957ead8982937ae1f82ae2964556f90ae6682103fa92428b4eb07b7"},"version":"5655e4ba"},{"id":"plugin","title":"统一插件采集与恢复","owner":"主控","kind":"work","after":["scope"],"minutes":105,"spent":4347.335041761398,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\extension-verified.log","sha256":"e674161d53be80297443ed1f93c71bc677bb6d2cf36c7461efc935f07c1b6ecc"},"version":"5655e4ba"},{"id":"integration","title":"单周联调与旧功能回归","owner":"主控","kind":"work","after":["engine","app","plugin","source"],"minutes":95,"spent":109.38422632217407,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\go-final.log","sha256":"dd319446d47d1adab9e24f20930e82b30b283a9aea73973afeeb18ed5df2c39e"},"version":"5655e4ba"},{"id":"review","title":"独立产品、技术及交付核对","owner":"主控","kind":"work","after":["integration"],"minutes":60,"spent":441.2220809459686,"running_at":null,"status":"blocked","failures":0,"note":"本地代码、技术复审与隔离联调已核。实装插件连接真实工作台及授权员工的业务链路未验，交付核对待审。按仅分支要求不合并、不部署。"},{"id":"delivery","title":"开发分支固定提交及交付","owner":"主控","kind":"delivery","after":["review"],"minutes":15,"spent":0,"running_at":null,"status":"todo","failures":0,"note":""}],"events":[{"at":1797907058.9669313,"step":"scope","action":"start","note":""},{"at":1797907059.4620988,"step":"scope","action":"done","note":""},{"at":1797907059.760724,"step":"scope","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\single.lock","sha256":"7c92ffbc38fb32627b09f6b3ef04f96689243472c0f42de3726e03da6aa3b0e9"},"version":"7c2b88b"},{"at":1797907060.111079,"step":"source","action":"start","note":""},{"at":1797907060.4568303,"step":"engine","action":"start","note":""},{"at":1797907060.8065674,"step":"app","action":"start","note":""},{"at":1797907061.1139014,"step":"plugin","action":"start","note":""},{"at":1797909497.9799578,"step":"engine","action":"done","note":""},{"at":1797909498.7526062,"step":"engine","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\engine-check.txt","sha256":"e9accb1b9ce586a483069b47ffc16b6eb231f52c4580f15428dd9dc9ba47a297"},"version":"75ed429-036624c"},{"at":1797910312.4756365,"step":"source","action":"done","note":""},{"at":1797910313.015242,"step":"source","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\source-check.json","sha256":"c8223d759090e549d7f5c56e2888bcc2fc3c02d843d1bdbb7e5f800d7e9e8947"},"version":"fb37e3eb-00b42828"},{"at":1797911369.5962663,"step":"app","action":"done","note":""},{"at":1797911369.9734735,"step":"app","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\portal-focus.log","sha256":"d97a525bd957ead8982937ae1f82ae2964556f90ae6682103fa92428b4eb07b7"},"version":"5655e4ba"},{"at":1797911408.4489431,"step":"plugin","action":"done","note":""},{"at":1797911408.942975,"step":"plugin","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\extension-verified.log","sha256":"e674161d53be80297443ed1f93c71bc677bb6d2cf36c7461efc935f07c1b6ecc"},"version":"5655e4ba"},{"at":1797911410.9542115,"step":"integration","action":"start","note":""},{"at":1797911520.3384378,"step":"integration","action":"done","note":""},{"at":1797911520.6532788,"step":"integration","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\tb-weekly-1222\\go-final.log","sha256":"dd319446d47d1adab9e24f20930e82b30b283a9aea73973afeeb18ed5df2c39e"},"version":"5655e4ba"},{"at":1797911521.9512672,"step":"review","action":"start","note":""},{"at":1797911963.1733482,"step":"review","action":"block","note":"本地代码、技术复审与隔离联调已核。实装插件连接真实工作台及授权员工的业务链路未验，交付核对待审。按仅分支要求不合并、不部署。"}],"updated":1797911963.1733482},"sha256":"646718a5d9908683a233269ac6382e2ce4c607c3c515efe42288163b98988ecf"}
~~~
<!-- /srin:execution:v1 -->

## 模块任务卡
- 2026-12-22 钱陈已更正“一周为维度，不是2周。暂时不合并，只要在分支上开发完整功能”。原 tb-weekly 计划停用。本次独立分支 codex/tb-channel-weekly-report，3fd8196 起，7c2b88b 为新验收依据。对有数本人已登录窗口只读核实 TB。无实际权限开通、合并、远程发布、生产或其他品牌动作。
- 负责人 srin。沿用 UI.md 与原工作站、品牌、统一插件、P1、员工授权、任务、审计、文件归档及下载。唯一报告周从周日到周六，两张表（UV 和 PAID），不查询其他周。中台复用有数字典、版本化分类和历史，运营无需懂内部标识。验证成功/不足/中断、同一周隔离、历史、拒绝和旧功能。无删除项。
- DeepSeek 官方仅送修订后的脱敏摘要。回复 weekly-requirements-review.txt 已核，单周拒收第二期、空值和零、版本和隔离纳入基线。独立验收设计 tb_independent 最终核准反例为任何自动查询第二周、同比或非两份输出均不通过。交付核对见下。仓库外证据 D:/AI_DEV/artifacts/ops-platform-v2/tb-weekly-1222。

## 本地分支核对

- 2026-12-22，钱陈指定 ToryBurch线上精品店。中台待更名事项已记入项目记忆。统一插件与中台任务协作，插件仅使用同源请求，无 RPA。未更改真实品牌、员工授权或部署配置。
- Core 与 P1 的产品提交为 3eac1cba，门户与统一插件为 5655e4ba。受检内容 335ca300072e172ae2b1e0a5c9fb7cfb8ef20a3df491a1513dab80db7c1137c6。原计划已停用并归档到仓库外 obsolete-two-week-plan.md。
- 真实取数与模拟工作台分开核对。真实有数只读指定一周。中台使用隔离临时存储及合成员工，浏览器界面使用本机模拟接口。所有下列证据名均相对上述仓库外目录。

| 需求 | 实测范围与结果 | 本地证据 |
| --- | --- | --- |
| 员工工作台 | 原入口只选一个周日，自动显示周六。跨年、第 53 周、未结束周均有用例。宽 1366、1440、1920、390 的深浅系统偏好均沿用浅色，无页面横向溢出 | mobile-workbench.png、mobile-before.png、portal-views.json、verified-1440-light.png |
| 有数两张明细 | 已登录店铺内运行采集脚本，消息由本地适配器驱动。2026-11-29 至 12-05，UV 288 行 24 列，PAID 424 行 25 列。各覆盖 7 天，逐列摘要与原始列一致，第二页为空 | source-check.json |
| 两份 Excel | 两个历史周分别复算，四份样表逐格一致。隔离中台任务下载的两份文件在 Excel 16.0 各改一笔明细后刷新保存重开，金额 77 到 87.5 和 84 到 94.5，UV 和订单不变 | engine-check.txt、go-book-check.log、checkbooks/refresh.jsonl |
| 字典与统计 | 固定原字典摘要。一级渠道分组、渠道描述前缀、未知、未匹配、零值和空白分别验证。无记录的空组不补零 | py-final.log、blank-verified.log |
| 规则 | 试算与启用、历史版本、提交冲突、同请求重复读回。窄屏试算截图为已启用第 2 版后的另一次草稿，三项指标均可见 | go-final.log、mobile-version.png、mobile-preview-final.png |
| 权限 | 错品牌、他人员工、无业务权限的管理员均被拒绝。四份归档、两次员工下载、一条任务及一条启用记录可查 | go-final.log、portal-focus.log |
| 中断与回归 | 等待登录显示处理动作，重验后按原任务接续。缺页、重放、丢回执、中断归档及撤权覆盖。插件在同源中台页核对任务和权限 | mobile-login.png、mobile-after.png、extension-verified.log、portal-focus.log |

## 评审与限制

- 需求核对已执行。内部技术首轮发现 7 项，修复后第二轮逐条通过。独立产品复审后已将等待动作写入按钮与状态，在手机宽度重新核对了试算表。交付核对材料为脱敏摘要，见 delivery-review.txt 及 delivery-evidence-review.txt。对空白、零、未匹配的补充核对见 blank-verified.log。
- 工作台共 1332 项通过，历史模块套件 WorkspaceAccess.test.tsx 按原设置跳过 12 项。相关专项 135 项通过，类型检查及构建通过。插件 159 项、P1 等 26 项、Core 周报专项 5 项、治理测试 109 项通过。Columbia 原有用例 TestColumbiaWorkspaceOptInWithoutDeviceEnrollment 失败，在改动前基线 3fd8196 的同一套 Go 源码复现，见 go-legacy.log 及 go-legacy-base.log，未更改该业务或放宽断言。
- 另从 0.3.0 的最终 ZIP 读取四个正式脚本，未改插件及产品源码。模拟浏览器消息和有数响应，采集前后各由本机真实 Core、P1 验证任务与权限，逐列接收两表并完成归档和下载。保留下载原件，再次通过 Excel 改值、刷新、保存、重开检查。证据见 package-e2e.log 和 package-test/refresh.jsonl。原件与副本均为合成数据。
- 开发提交已固定，交付核对待审。插件包未安装到用户浏览器，未与获正式权限的员工及真实中台做整链路实测。本次只做分支，未推送、合并或发布。后续获实装联调授权并核准正确品牌、权限和测试入口后，从该候选原工作台复核任务、文件、版本和权限回执，再复核交付。旧映射不作为开通依据。
