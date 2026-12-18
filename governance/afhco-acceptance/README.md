# AF/HCO 交付检查

见[需求](REQUIREMENTS.md)及[用例](ACCEPTANCE.yaml)。按原流程读 UI.md 与批准稿。实际命令从项目根目录运行，统一前缀为 `python scripts/check_acceptance.py`。下面的复用说明中已接入项目使用默认配置，不需重新安装。恢复已在研的分支也要先核对可信基线，不以旧分支缺少检查器为豁免。

### 促销范围与证据

2026-12-18 确认的范围适用于 AF/HCO 促销复查。新任务按品牌、完整 KIC 和选填的促销时段核对，历史模板和已执行任务保留原条件。旧专项中的价格标记主筛选、只查同类满折等条件不再用于限制新任务。展示标签自身的有效期和购物车实际叠加另行验证，不能沿用两项旧结论，也不能因缺这两项就判定本次复查异常。

RULES 的实操记录要能追溯到同次核对的品牌与店铺、原表范围、目标和同期活动编号、状态、实际起止、商品交集及报告明细。对照有预期时段与无预期时段两种原表。用一款商品分别与多场活动重叠的明细验证逐对提示，另核对上场结束后下一秒接档、同期没有共同商品、数据不完整等情形。保留原始截图与脱敏记录，分清真实查询、离线回放和合成测试。合成样例不代替真实业务验收。

标准独立评审并合入后使用新的仓库外锁，保留旧锁和历史回执。原有 11 项均需在同一候选版本核对，发布后重新实测。旧版结果、其他修复的专项回执和本次标准自测均不得代替新版业务证据。

### 项目接入点

- 使用主分支已评审的标准，在产品开发前独立保存仓库外锁，恢复时用同一锁。用户批准的范围变更单独提交并复审，不能随产品改动一起降低条件。
- GitHub 原治理流程从合并基线提取检查器，验证 AF/HCO 产品改动与唯一允许的脱敏回执 `acceptance/afhco/ci.json`。按品牌专属路径、共享文件改动行中的品牌标识判断。共享逻辑不含品牌标识时由主控补查，不能将未触发当作验收通过。首次安装不允许混合产品改动。
- 固定候选后运行 release。先在本机生成回执，再单独提交或替换脱敏回执，运行 `python scripts/acceptance_ci.py <已接入的基线提交>`。实际发布前复查原件，沿用项目测试、独立复审和 GitHub 到公司交付树及产物映射。部署后以同版本和新实测凭据运行 verify。未授权时禁止外发试验消息。

- `plan` 检查编号和依据。`freeze --lock 仓库外新文件` 创建一次性摘要，后续使用 `plan --lock 同一文件` 对照。锁由主控保管，不能由实现者改写。摘要与原确认记录不符立即查明原因。
- `diagnose --evidence 本机观察.json` 输入 observations 对象，按编号列实际观测。FAIL 为明确不符，MISSING 为未测，MATCH 只表示给出的事实吻合。即使没有失败也不代表发布许可。
- 在固定候选上执行 `fingerprint`，输出 policy 和 source。source 取产品目录 Git 对象，不受独立证据提交的影响。冻结基线或产品有未提交变化均会阻断正式验收。
- `review-target --lock 锁 --evidence 本机证据.json` 输出审查对象摘要。审查者收到角色允许的信息和这一摘要，审查回执由主控收集，任何证据变化都要重新核对。独立审查角色的原文、来源和实际身份另留本机。
- `release --lock 锁 --evidence 候选证据.json --receipt 新回执路径` 验证候选实测和复审。回执仅含基线、产品与证据摘要、用例标识和布尔事实。原始证据不得入库。按项目政策核对上一基线、测试、候选与授权后才能发布。`ci --evidence 回执路径` 仅检查回执一致性，不验证本机原件。不能用 CI 代替 release。
- `verify --lock 锁 --evidence 上线后证据.json --receipt 原回执路径 --candidate 本机候选证据.json` 复验同产品的目标环境，保留同一候选版本标识，用新运行编号补充部署回执、实测和再次走查。缺项不算通过。任一非零退出码阻止对应阶段。

## 证据格式

证据根文件为 JSON，包含 phase（release 或 verify）、environment（候选用 CANDIDATE，实测用基线中的环境）、run（每次运行唯一编号）、version（实际版本）、author（单个实现者标识或全部实现者标识的数组）、source、policy、observations、proof、reviews。每个文件引用均为相对证据目录的 path 和小写 sha256，原件应先脱敏再固定，目录必须与仓库分离。含有不同作者时需将所有实现者排除在独立审查之外。

- observations[编号] 为该项实际采集的布尔事实。proof[编号] 中 screenshot 引用原始 PNG/JPEG，record 引用 JSON 实操记录。记录要写 case、source、run、environment、observed（与该项实测相同）、timestamp 和 receipt（可追溯的脱敏回执或轨迹摘要）。上线后使用新的操作记录。
- reviews.product 和需要时的 reviews.technical 分别引用审查回执，含 role、reviewer、target、verdict、blockers（数组）、notes。产品回执还需 black_box 布尔值及 cases 逐项判定。仅 PASS 且无阻断项可进入下一步。审查者必须独立，不能把另一个称呼当作另一个人。
- verify 时 deployment 引用部署回执，含 source、environment、version、run、candidate（候选回执的 bundle_digest）、release_id 和 ready。必须与项目真实部署记录逐项核对。不使用任何账号密码、Cookie、Token 或个人信息作证据。
