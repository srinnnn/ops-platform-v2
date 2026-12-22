<!-- srin:execution:v1 -->
## rituals-plugin-1222 · Rituals 新品核价从已核 GitHub 主线独立分支开发，复用 PDF 原流程，统一插件双渠道取数，中台核价，实店与发布单列

验收 1/6（16%） · 已用 4分51秒 · 剩余 50分10秒
剩余最长路径 bridge → check → branch → live，按现有估时 46分00秒，未计未知等待。
- scope · 确认基线、依赖和独立验收 · 主控 · 已验 · 4分50秒 · 13e14bfb
- collect · 双渠道只读取数与身份完整性保护 · 插件 · 进行中 · 0分01秒
- bridge · 中台任务、原单恢复与报告路径 · 主控 · 进行中 · 0分00秒
- check · 候选集成、回归和独立复核 · 主控 · 待开始 · 0分00秒
- branch · 核实 GitHub 工作分支与交付边界 · 主控 · 待开始 · 0分00秒
- live · 实店双渠道及全流程验收 · 主控 · 待开始 · 0分00秒
~~~json
{"data":{"task":"rituals-plugin-1222","root":"D:\\AI_DEV\\worktrees\\ops-platform-v2\\rituals-plugin-1222","goal":"Rituals 新品核价从已核 GitHub 主线独立分支开发，复用 PDF 原流程，统一插件双渠道取数，中台核价，实店与发布单列","mode":"local","budget":55,"started":1797925418.4147923,"steps":[{"id":"scope","title":"确认基线、依赖和独立验收","owner":"主控","kind":"work","after":[],"minutes":7,"spent":289.8149824142456,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\rituals-plugin-1222\\baseline.json","sha256":"4fbeea3945ed62e0dcd8a5ddc9aa952b5458f29711958066734a0f83b7a86283"},"version":"13e14bfb"},{"id":"collect","title":"双渠道只读取数与身份完整性保护","owner":"插件","kind":"work","after":["scope"],"minutes":17,"spent":0,"running_at":1797925708.9655378,"status":"active","failures":0,"note":""},{"id":"bridge","title":"中台任务、原单恢复与报告路径","owner":"主控","kind":"work","after":["scope"],"minutes":18,"spent":0,"running_at":1797925709.2315793,"status":"active","failures":0,"note":""},{"id":"check","title":"候选集成、回归和独立复核","owner":"主控","kind":"work","after":["bridge","collect"],"minutes":14,"spent":0,"running_at":null,"status":"todo","failures":0,"note":""},{"id":"branch","title":"核实 GitHub 工作分支与交付边界","owner":"主控","kind":"work","after":["check"],"minutes":4,"spent":0,"running_at":null,"status":"todo","failures":0,"note":""},{"id":"live","title":"实店双渠道及全流程验收","owner":"主控","kind":"delivery","after":["branch"],"minutes":10,"spent":0,"running_at":null,"status":"todo","failures":0,"note":""}],"events":[{"at":1797925418.672234,"step":"scope","action":"start","note":""},{"at":1797925708.4872165,"step":"scope","action":"done","note":""},{"at":1797925708.7405212,"step":"scope","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\rituals-plugin-1222\\baseline.json","sha256":"4fbeea3945ed62e0dcd8a5ddc9aa952b5458f29711958066734a0f83b7a86283"},"version":"13e14bfb"},{"at":1797925708.9655378,"step":"collect","action":"start","note":""},{"at":1797925709.2315793,"step":"bridge","action":"start","note":""}],"updated":1797925709.2315793},"sha256":"632998f8675f783c48aac99742261e9f5ec5e3ffa40a22c7b1d806525a15957b"}
~~~
<!-- /srin:execution:v1 -->

## 本轮授权与依据
12 月 22 日从 GitHub main 13e14bfb 创建 codex/rituals-plugin-1222 独立开发，远端起点已读回。只做分支开发。保留旧员工机、原单、其他品牌和历史入口。基线见同目录 REQUIREMENTS.md 与 ACCEPTANCE.yaml。独立验收设计已采纳渠道不全、错店、断线、跨任务、回读与性能反例。DeepSeek 官方需求核对已取得脱敏回执，见本机证据目录 rituals-plugin-1222/requirements-review.txt。实店接口与数据、权限和速度未确认。未发布。
