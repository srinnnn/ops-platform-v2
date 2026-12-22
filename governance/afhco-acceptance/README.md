# AF/HCO 复查参考用例

[业务需求](REQUIREMENTS.md)和[用例](ACCEPTANCE.yaml)供专项回归时选用。日常开发、版本同步、合并与发布按[项目流程](../../AGENTS.md#ai-development-workflow)核对实际改动，无需提交 AF/HCO 专项回执。

### 促销范围与证据

2026-12-18 确认的范围适用于 AF/HCO 促销复查。新任务按品牌、完整 KIC 和选填的促销时段核对，历史模板和已执行任务保留原条件。旧专项中的价格标记主筛选、只查同类满折等条件不再用于限制新任务。展示标签自身的有效期和购物车实际叠加另行验证，不能沿用两项旧结论，也不能因缺这两项就判定本次复查异常。

RULES 的实操记录要能追溯到同次核对的品牌与店铺、原表范围、目标和同期活动编号、状态、实际起止、商品交集及报告明细。对照有预期时段与无预期时段两种原表。用一款商品分别与多场活动重叠的明细验证逐对提示，另核对上场结束后下一秒接档、同期没有共同商品、数据不完整等情形。保留原始截图与脱敏记录，分清真实查询、离线回放和合成测试。合成样例不代替真实业务验收。

### 弹窗与中台分工

2026-12-21 经本人确认，分项进度、待办和历史入口移到 HISTORY 验收。中台截图和实操记录须能串起同一任务从处理中、出现待办到查看历史报告的过程，不能只截已完成的报告。POPUP 对照中台断开、平台未打开、页面已打开但未登录、登录有效以及有更新时的弹窗截图。核对当前版本、更新提示和操作指引，弹窗不再提供任务进度、待办或历史入口。两项分别取证，不能相互替代。

### 可选的本地专项核对

需要复核整套历史用例时，在项目根目录运行 `python scripts/check_acceptance.py`，下列命令省略此前缀。下文的版本、证据和复审格式仅适用于这套工具。锁、截图、原始记录和回执保存在仓库外。真实查询、消息和发布须遵守授权范围。

- `plan` 检查编号和依据。`freeze --lock 仓库外新文件` 创建一次性摘要，后续使用 `plan --lock 同一文件` 对照。锁由主控保管，不能由实现者改写。摘要与原确认记录不符立即查明原因。
- `diagnose --evidence 本机观察.json` 输入 observations 对象，按编号列实际观测。FAIL 为明确不符，MISSING 为未测，MATCH 只表示给出的事实吻合。即使没有失败也不代表发布许可。
- 在固定候选上执行 `fingerprint`，输出 policy 和 source。source 取产品目录 Git 对象，不受独立证据提交的影响。运行工具前检查基线和产品树是否有未提交变化。
- `review-target --lock 锁 --evidence 本机证据.json` 输出审查对象摘要。审查者收到角色允许的信息和这一摘要，审查回执由主控收集，任何证据变化都要重新核对。独立审查角色的原文、来源和实际身份另留本机。
- `release --lock 锁 --evidence 候选证据.json --receipt 新回执路径` 验证候选实测和复审。回执仅含基线、产品与证据摘要、用例标识和布尔事实。原始证据不得入库。按项目政策核对上一基线、测试、候选与授权后才能发布。
- `verify --lock 锁 --evidence 上线后证据.json --receipt 原回执路径 --candidate 本机候选证据.json` 复验同产品的目标环境，保留同一候选版本标识，用新运行编号补充部署回执、实测和再次走查。缺项不算通过。非零退出码表示本次专项核对未通过。

## 证据格式

证据根文件为 JSON，包含 phase（release 或 verify）、environment（候选用 CANDIDATE，实测用基线中的环境）、run（每次运行唯一编号）、version（实际版本）、author（单个实现者标识或全部实现者标识的数组）、source、policy、observations、proof、reviews。每个文件引用均为相对证据目录的 path 和小写 sha256，原件应先脱敏再固定，目录必须与仓库分离。含有不同作者时需将所有实现者排除在独立审查之外。

- observations[编号] 为该项实际采集的布尔事实。proof[编号] 中 screenshot 引用原始 PNG/JPEG，record 引用 JSON 实操记录。记录要写 case、source、run、environment、observed（与该项实测相同）、timestamp 和 receipt（可追溯的脱敏回执或轨迹摘要）。上线后使用新的操作记录。
- reviews.product 和需要时的 reviews.technical 分别引用审查回执，含 role、reviewer、target、verdict、blockers（数组）、notes。产品回执还需 black_box 布尔值及 cases 逐项判定。仅 PASS 且无阻断项可进入下一步。审查者必须独立，不能把另一个称呼当作另一个人。
- verify 时 deployment 引用部署回执，含 source、environment、version、run、candidate（候选回执的 bundle_digest）、release_id 和 ready。必须与项目真实部署记录逐项核对。不使用任何账号密码、Cookie、Token 或个人信息作证据。
