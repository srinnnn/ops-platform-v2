<!-- srin:execution:v1 -->
## promo-workspace · 接续双品牌活动自动化，限时一小时开发普通券、阶梯券和专区的原表处理、核对与本地联调，维持真实操作关闭

验收 4/4（100%） · 已用 47分01秒 · 剩余 13分00秒
- scope · 核对现场、独立需求与冻结本次验收边界 · 主控 · 已验 · 6分11秒 · 06d15af
- excel · 原表读取、差异与配置文件实测 · 主控及独立开发 · 已验 · 20分09秒 · 33b549b
- entry · 同源任务入口及受控访问联调 · 主控 · 已验 · 22分27秒 · b8ecae5
- check · 同版工作路径实操、回归和独立复核 · 主控 · 已验 · 17分13秒 · 00a9671
已登记全部证据。仍须按项目规则核实内容和授权。
~~~json
{"data":{"task":"promo-workspace","root":"D:\\AI_DEV\\worktrees\\ops-aape-bape-promo","goal":"接续双品牌活动自动化，限时一小时开发普通券、阶梯券和专区的原表处理、核对与本地联调，维持真实操作关闭","mode":"local","budget":60,"started":1797847370.0,"steps":[{"id":"scope","title":"核对现场、独立需求与冻结本次验收边界","owner":"主控","kind":"work","after":[],"minutes":7,"spent":370.78543615341187,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\plan.lock","sha256":"e50d2b014d088a2fce980178a27c2e2914e3c4503e0cb14f2c50e3f4b202579e"},"version":"06d15af"},{"id":"excel","title":"原表读取、差异与配置文件实测","owner":"主控及独立开发","kind":"work","after":["scope"],"minutes":21,"spent":1208.0344626903534,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\files.json","sha256":"2fb61fbf99c1691e2a163b4279eaf5074ddf5bd8978a2be3cfa13d2fcea00082"},"version":"33b549b"},{"id":"entry","title":"同源任务入口及受控访问联调","owner":"主控","kind":"work","after":["scope"],"minutes":24,"spent":1346.9126427173615,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\qa-phone-test.png","sha256":"274cbf7eff12d0caa9905be9eff8a3e62ecb90a0a200856e3a9f8a7a9de37273"},"version":"b8ecae5"},{"id":"check","title":"同版工作路径实操、回归和独立复核","owner":"主控","kind":"delivery","after":["excel","entry"],"minutes":20,"spent":1032.606113433838,"running_at":null,"status":"verified","failures":0,"note":"本地限定范围的四项检查通过，实店、合并和发布仍未放行。","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\candidate-receipt.json","sha256":"1eb6f4d235c8280e406134794e9428dd2d99a9996e01f59cbd34b9b1a13b4f7c"},"version":"00a9671"}],"events":[{"at":1797847438.9857721,"step":"scope","action":"start","note":""},{"at":1797847809.7712083,"step":"scope","action":"done","note":""},{"at":1797847810.0978081,"step":"scope","action":"verify","note":"","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\plan.lock","sha256":"e50d2b014d088a2fce980178a27c2e2914e3c4503e0cb14f2c50e3f4b202579e"},"version":"06d15af"},{"at":1797847810.3730695,"step":"excel","action":"start","note":""},{"at":1797847810.6290252,"step":"entry","action":"start","note":""},{"at":1797849018.4075322,"step":"excel","action":"done","note":""},{"at":1797849018.6151133,"step":"excel","action":"verify","note":"","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\files.json","sha256":"2fb61fbf99c1691e2a163b4279eaf5074ddf5bd8978a2be3cfa13d2fcea00082"},"version":"33b549b"},{"at":1797849157.541668,"step":"entry","action":"done","note":""},{"at":1797849157.864992,"step":"entry","action":"verify","note":"","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\qa-phone-test.png","sha256":"274cbf7eff12d0caa9905be9eff8a3e62ecb90a0a200856e3a9f8a7a9de37273"},"version":"b8ecae5"},{"at":1797849158.0962894,"step":"check","action":"start","note":""},{"at":1797850190.7024028,"step":"check","action":"done","note":""},{"at":1797850190.8923056,"step":"check","action":"verify","note":"本地限定范围的四项检查通过，实店、合并和发布仍未放行。","proof":{"file":"C:\\Users\\18092\\ego\\promo-workspace-20261221-1802\\candidate-receipt.json","sha256":"1eb6f4d235c8280e406134794e9428dd2d99a9996e01f59cbd34b9b1a13b4f7c"},"version":"00a9671"}],"updated":1797850190.8923056},"sha256":"249da3a94eeb044e0959b61d0c0342d561a517a14e972db571aeabb803e8360c"}
~~~
<!-- /srin:execution:v1 -->


## 本次确认与证据

- 用户确认沿用「配置工作台 → 创建配置任务」，合并普通券、阶梯券、折扣专区到「优惠活动配置」。删除零项，原调价和复查保留。只到上传、预览和下载待核对文件，不接实店执行，不改权限。
- 18:02 起限时 60 分钟。需求核对由 DeepSeek 处理脱敏摘要，原答复在 C:/Users/18092/ego/promo-workspace-20261221-1802/requirements.txt。已采纳领用时段、整款、保留原值、上限 10000、导航与跨品牌防混用。真实商家导入和复查条件未计为首版成果。用户另行确认了原入口的接入方式。验收锁 plan.lock，基线 06d15af。
- 开发与监督分离。联调代码 33b549b。本地浏览器使用隔离的 .localhost 域、合成员工、回环 Core 内存数据库和测试同源映射。真实 Portal 构建、P3 读表预览、Core 权限和应用入口，未走生产网关。初验截图和实际下载回读见同目录 files.json。Qwen 合成文案调用因本机未配置凭据未完成。旧版技术复审未放行，详见上阶段记录。


## 本地验收结论

2026-12-21 18:49 北京时间，用户确认的本地范围已验 4/4。产品版本 00a9671a2ba1da4b7d83d04d0cbae266465c4e5b，分支 codex/aape-bape-promo-config。上阶段独立结论仍见 [原任务](../promo-config/TASK_STATE.md)。复审及实操文件均在上列本机证据目录。未对外上传任何实际业务文件或源码。

| 核对项 | 实测结果 | 记录 |
|---|---|---|
| 入口 | 在原创建配置任务窗口切换两品牌和三类活动。原售价调整表单、复查工作台可打开，未执行业务。键盘切换正常。1366×768、1440×900、1920×1080、390×844 切换系统明暗偏好，宿主保持浅色。手机前后值纵向排列。 | ENTRY.json 和 verified-*.png |
| 输入 | 模板按品牌和类型绑定，领券与付款分开。错品牌、指定规格、缺少原标签和仓库商品均指出问题并禁止生成。超 10000 款不截断。 | INPUT.json、workbook-final.log |
| 输出 | 6 份模板与 6 份待核对文件实际下载并重开。保留商品前导零、参活及移出行号。标签和价格各自列出变化，原值确认为空保留明确标记。核对导航图片引用、显示与内链。 | OUTPUT.json、files-final.json |
| 隔离 | 缺少应用或操作权限不能下载，换品牌、换人、改原件、生成中停用均拦截。用合成表禁止外连、写盘和外部进程再回放，6 组均未触发，发布动作全部拒绝。 | SAFETY.json、replay-final.json |

- 新功能独立技术复审首轮 33b549b 阻断生成过程中授权过期仍返回文件。修复后逐项验证撤权、换人和停用，复审人 /root/correctness 确认 00a9671 已纠正。接口文档总述可补充文件用途，详细契约已列明。本机 technical.json 仅覆盖本轮新增路径。
- 独立产品首轮 b8ecae5 发现专区已核实无标签在结果表留空。两处均保留标记并回读。手机底部保留品牌和活动类型。复验人 /root/productcheck 按四项核对 27 张截图和 12 份文件，见 product.json。
- DeepSeek 需求核对已执行。交付核对 18:46 与 18:49 仅提供同版允许分享的脱敏摘要及合成回放字段，外部版本代号零零甲对应 00a9671。首次指出外连证据不足，补交禁止外连回放后确认限定本地符合。见 delivery-00a9671.txt 和 delivery-evidence-00a9671.txt。候选证据脚本通过，回执 candidate-receipt.json。
- 前端类型检查、构建和 1295 项通过，12 项历史专项原本停用。P3 独立规则 35 项通过，共用套件末组 87 项通过，含 19 项文件与 HTTP 用例。仓库检查 109 项、治理及边界通过。Core 入口普通及基础构建定向回归、静态检查、OpenAPI 与既有执行协议文件比对通过。全量 Core 有 18 个顶层测试失败，06d15af 基线复现相同名单，含公司专用配置和采集资产缺失、冻结协议及原有范围检查，见 core-full.txt、go-before.txt。
- 已停止本次回环服务、关闭任务浏览器空间并清理已合入的两个开发工作树。未改真实权限、未联调实店、未合并发布。正式导入前仍需核对 AAPE 的实际中台编号、商家店铺和模板，取得两店业务原表、真实旧清单及对应授权，处理上阶段复审及全量检查缺口，按[规划](../../../governance/p3-promo/REQUIREMENTS.md)逐店验收。
