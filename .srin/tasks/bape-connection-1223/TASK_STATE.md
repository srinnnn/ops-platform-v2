<!-- srin:execution:v1 -->
## bape-connection-1223 · 在 GitHub 独立分支精简连接界面，消除店22核价手工准备和旧单误判，不合并发布

验收 1/4（25%） · 已用 2分26秒 · 剩余 17分35秒
剩余最长路径 candidate → review → branch，按现有估时 17分00秒，未计未知等待。
- baseline · 先固定验收条件与保护项 · 主控 · 已验 · 1分13秒 · 73066316
- candidate · 修复与本地测试 · 主控及分模块开发 · 进行中 · 0分00秒
- review · 同版本实操与独立复核 · 主控和审查者 · 待开始 · 0分00秒
- branch · 推送并核实工作分支 · 主控 · 待开始 · 0分00秒
~~~json
{"data":{"task":"bape-connection-1223","root":"D:\\AI_DEV\\worktrees\\ops-platform-v2\\bape-connection-1223","goal":"在 GitHub 独立分支精简连接界面，消除店22核价手工准备和旧单误判，不合并发布","mode":"local","budget":20,"started":1797991148.0,"steps":[{"id":"baseline","title":"先固定验收条件与保护项","owner":"主控","kind":"work","after":[],"minutes":3,"spent":72.2474524974823,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-platform-v2\\bape-connection-1223\\governance\\bape-connection-1223\\ACCEPTANCE.yaml","sha256":"98a38c1ea9d65f07439e00fd2f6314eb25b2c6d2ce9140f123d49135a040a2e4"},"version":"73066316"},{"id":"candidate","title":"修复与本地测试","owner":"主控及分模块开发","kind":"work","after":["baseline"],"minutes":11,"spent":0,"running_at":1797991293.7766109,"status":"active","failures":0,"note":""},{"id":"review","title":"同版本实操与独立复核","owner":"主控和审查者","kind":"work","after":["candidate"],"minutes":4,"spent":0,"running_at":null,"status":"todo","failures":0,"note":""},{"id":"branch","title":"推送并核实工作分支","owner":"主控","kind":"delivery","after":["review"],"minutes":2,"spent":0,"running_at":null,"status":"todo","failures":0,"note":""}],"events":[{"at":1797991221.173627,"step":"baseline","action":"start","note":""},{"at":1797991293.4210794,"step":"baseline","action":"done","note":""},{"at":1797991293.5993989,"step":"baseline","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-platform-v2\\bape-connection-1223\\governance\\bape-connection-1223\\ACCEPTANCE.yaml","sha256":"98a38c1ea9d65f07439e00fd2f6314eb25b2c6d2ce9140f123d49135a040a2e4"},"version":"73066316"},{"at":1797991293.7766109,"step":"candidate","action":"start","note":""}],"updated":1797991293.7766109},"sha256":"b880f5d9f1492a14ab0f26264b6dd657a09483500c5d732684ebaa5808cf0c7b"}
~~~
<!-- /srin:execution:v1 -->

### 需求核对
2026-12-23 10:00，DeepSeek 官方接口，仅脱敏目标与边界。采纳独立验收设计和顾问对历史幂等、后台标签、店铺错配、权限及全量规格的负例。原始回执保留于本机 req-review.txt。工作分支只做本地隔离检查，真实环境未授权。交付核对未到阶段。
原有任务列表无法按原提交唯一查单。HISTORY 验收条件原样保留，在改动服务前把 functions 纳入同版本核对，仅读本人、同品牌应用店铺的提交。原摘要保留。
