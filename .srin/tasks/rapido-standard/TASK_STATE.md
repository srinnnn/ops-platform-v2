<!-- srin:execution:v1 -->
## rapido-standard · RAPIDO 单场双品牌 P3 独立确认标准与 P4 实店只读自动比对，商家后台零写入

验收 4/4（100%） · 已用 51分06秒
- scope · 核实输入来源与原入口，固定验收基线 · 主控 · 已验 · 5分36秒 · c5ada79047fb185b2c8a6407c7be31efdefdd0d6
- standard · 隔离确认版本与读取权限，原工作台对接 · 主控与模块开发 · 已验 · 23分41秒 · 16e01ed2a635b0bad5fd6fe5a70e7b179cec6860
- compare · 同场自动比对、证据完整性与回归 · 主控与模块开发 · 已验 · 23分41秒 · 16e01ed2a635b0bad5fd6fe5a70e7b179cec6860
- verify · 原入口实操、同版独立核对与验收 · 主控 · 已验 · 21分49秒 · 16e01ed2a635b0bad5fd6fe5a70e7b179cec6860
已登记全部证据。仍须按项目规则核实内容和授权。
~~~json
{"data":{"task":"rapido-standard","root":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan","goal":"RAPIDO 单场双品牌 P3 独立确认标准与 P4 实店只读自动比对，商家后台零写入","mode":"local","budget":null,"started":1797856916.5510175,"steps":[{"id":"scope","title":"核实输入来源与原入口，固定验收基线","owner":"主控","kind":"work","after":[],"minutes":10,"spent":335.4361729621887,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\.srin\\tasks\\rapido-standard\\REQUIREMENTS.md","sha256":"a6bc9c7e258cbd1b2abc994e0e7d3a9823fcb5c1c82786e43e63aaaca82bcc02"},"version":"c5ada79047fb185b2c8a6407c7be31efdefdd0d6"},{"id":"standard","title":"隔离确认版本与读取权限，原工作台对接","owner":"主控与模块开发","kind":"work","after":["scope"],"minutes":30,"spent":1420.508540391922,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-standard-20261221-2041\\regression-go.log","sha256":"1ead6f47de8a950f17a8eca20eb642c98ddc738d74b04f5d0925bc686122bc97"},"version":"16e01ed2a635b0bad5fd6fe5a70e7b179cec6860"},{"id":"compare","title":"同场自动比对、证据完整性与回归","owner":"主控与模块开发","kind":"work","after":["scope"],"minutes":30,"spent":1420.6386337280273,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-standard-20261221-2041\\regression-go.log","sha256":"1ead6f47de8a950f17a8eca20eb642c98ddc738d74b04f5d0925bc686122bc97"},"version":"16e01ed2a635b0bad5fd6fe5a70e7b179cec6860"},{"id":"verify","title":"原入口实操、同版独立核对与验收","owner":"主控","kind":"delivery","after":["standard","compare"],"minutes":50.05179588397344,"spent":1308.1861481666565,"running_at":null,"status":"verified","failures":0,"note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-standard-20261221-2041\\receipt.json","sha256":"6f1524d6525bc3cf2d980df9d4196b0a6f8c8e8a6601fd1931813b2ace9a9dcc"},"version":"16e01ed2a635b0bad5fd6fe5a70e7b179cec6860"}],"events":[{"at":1797856916.6810913,"step":"scope","action":"start","note":""},{"at":1797857252.1172643,"step":"scope","action":"done","note":""},{"at":1797857252.2742429,"step":"scope","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\worktrees\\ops-v2-rapido-review-plan\\.srin\\tasks\\rapido-standard\\REQUIREMENTS.md","sha256":"a6bc9c7e258cbd1b2abc994e0e7d3a9823fcb5c1c82786e43e63aaaca82bcc02"},"version":"c5ada79047fb185b2c8a6407c7be31efdefdd0d6"},{"at":1797857252.4327717,"step":"standard","action":"start","note":""},{"at":1797857252.5761218,"step":"compare","action":"start","note":""},{"at":1797858672.941312,"step":"standard","action":"done","note":""},{"at":1797858673.074818,"step":"standard","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-standard-20261221-2041\\regression-go.log","sha256":"1ead6f47de8a950f17a8eca20eb642c98ddc738d74b04f5d0925bc686122bc97"},"version":"16e01ed2a635b0bad5fd6fe5a70e7b179cec6860"},{"at":1797858673.2147555,"step":"compare","action":"done","note":""},{"at":1797858673.3551803,"step":"compare","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-standard-20261221-2041\\regression-go.log","sha256":"1ead6f47de8a950f17a8eca20eb642c98ddc738d74b04f5d0925bc686122bc97"},"version":"16e01ed2a635b0bad5fd6fe5a70e7b179cec6860"},{"at":1797858673.5036247,"step":"verify","action":"start","note":""},{"at":1797859636.6113777,"step":"verify","action":"adjust","note":"同版复查补充 Excel 原生另存复读、版本隔离与只读拒绝回执，独立评估和回执核验一起收尾","old_minutes":22,"remaining_minutes":34.0},{"at":1797859981.6897728,"step":"verify","action":"done","note":""},{"at":1797859981.8222644,"step":"verify","action":"verify","note":"","proof":{"file":"D:\\AI_DEV\\artifacts\\ops-platform-v2\\rapido-standard-20261221-2041\\receipt.json","sha256":"6f1524d6525bc3cf2d980df9d4196b0a6f8c8e8a6601fd1931813b2ace9a9dcc"},"version":"16e01ed2a635b0bad5fd6fe5a70e7b179cec6860"}],"updated":1797859981.8222644},"sha256":"7cb92b710eca74dd84697574d8ff24309817b947607e32183fdde40a3a608b7a"}
~~~
<!-- /srin:execution:v1 -->

## 本地开发已验收，实店业务仍待核对

- [本轮范围](REQUIREMENTS.md) · [验收约定](ACCEPTANCE.yaml) · [使用说明](../../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)。需求基线 c5ada79，代码 16e01ed。4/4 项本地开发已验证，五项候选检查均匹配。未收到独立业务定稿，未代为确认或修改任何商家参数。未推送、合并、发布、开通线上权限或接入正式任务。
- 实操与回执保存在仓库外 `D:/AI_DEV/artifacts/ops-platform-v2/rapido-standard-20261221-2041`。从 candidate.json 读取 case- 开头的五项记录。receipt.json 对应复审对象 `c8c197f7fe26194a24d2fb55a6bc9e90ae52fc80452611413ad5f2d131d0365d`。
- 仅用户指定的双12甄选礼遇允许 RAPIDO 与 BEANPOLE 共用。以授权 Ego 会话所示商家主体、唯一活动记录及登记五字段定位，店铺为本机逻辑标识，未取得独立物理店号。只用于本机单人复查，标准操作人绑定本机账号摘要。实店本机库确认行数为零。
- 本地员工工作台端口 21881，在本次授权 Ego 会话中保留 P3 入口。退出工作台登录或服务结束后需重新授权启动。快照仅为启动时读取，重新打开 P4 时核对同场当前确认版本，不自动刷新商家数据。

| 验收项 | 实测及边界 | 证据文件 |
| --- | --- | --- |
| 文件与确认 | 交付本场待填表。B6 两品牌共用，B10 商品范围待填，B11 排除未确认。Excel 原生另存临时合成副本，同版读回货号 0012 及排除项。实店空表与模拟文件分别定位 B8、A1，确认记录前后为空 | book/RAPIDO-双12甄选礼遇-复查标准待填.xlsx、roundtrip.json、correspondence.json、blank-error.png、wrong-file.png |
| 隔离 | 模拟确认、重启读取及重复选同文件，第 1 版不重复生成。变更至第 2 版拒绝重放，换用户、活动、模式查不到旧版。独立无会话客户端 403 | preview.png、confirmed.png、restart.json、isolation.json、denied.png、unauth.json |
| 自动核对 | 模拟两边各 2 个货号，少 TEST-B、多 TEST-X，后者同时命中排除。起止与第 2 档有差异。实店缺定稿，未据关闭推断历史，商家排除项尚未单独核验 | sample-compare.json、sample-compare.png、sample-phone.png、real.png、real-narrow.png |
| 原工作台 | 从 P3、P4 常规促销原入口，换品牌无旧版。桌面实得 1365、1367、1440、1920，模拟窄屏 392，两种系统偏好均为现有浅色界面。未用真机、未单独调浏览器缩放或逐次测交互耗时 | p3-list.png、real-p3.png、p3-phone.png、p4-list.png、p4-small.png、p4-regular.png、real-dark.png、another.png |
| 只读及回归 | 2026-12-21 21:13:20 北京时间，列表唯一匹配后两次 GET 读详情，中间仅 POST 查询原已选清单，均 200，前后摘要一致。11,188 个唯一货号。十项参考设置九项相符，活动结束后关闭。原手工预览、模拟确认读回和原四类业务合成回归在内，故意错价检出，其他三项符合预设 | match.json、observation.json、guard.json、manual.png、fixture.log、node4-rapido-evidence.json |

## 同版复核

- 246 项 Python 与本机接口回归、29 项 Node 用例、109 项项目脚本、前端 1,387 项通过。WorkspaceAccess 原有 12 项跳过，未计通过。本次 RapidoStandard 专测、原入口撤权与恢复实操另验。类型检查、构建、边界、治理检查通过。启动联调发现独立解释器路径错误，已修复并增加隔离启动用例。
- 独立技术复核核对实际变更与调用路径，首轮退回的授权会话隔离、固定设置告知、错列拦截、缺明细仍保留已核事实均在第二轮通过。独立产品黑盒走查原始回执和截图通过。窄屏时区可能折行，确认与取消按钮同色。演练图中同一货号可命中两个分类，不叠加计数。首份模拟回执与记录在 Windows 文件名大小写冲突，已分名后从同版 P3 重开 P4 补采。两位审查者复核新目标，137 个文件引用复算吻合。见 technical.json、product.json。
- DeepSeek 需求核对于 2026-12-21 20:41 至 20:47 进行，只发脱敏目标与保护项。采纳“开发通过仅证明模拟链路”“实店通过还须验真实文件版本”及防止汇总替代明细、扩场和误发布等反例，固定在 c5ada79。
- DeepSeek 交付核对于 21:15 至 21:32 分项进行。仅发 16e01ed 同版脱敏观测与合成反例，不含真实业务附件、地址、身份、密钥、代码或截图。首次答复不完整未采纳。补充原生 Excel 读写、模板对应关系、空版前后回执、离线违规轨迹拒绝与版本隔离。顾问一度把商品范围当作品牌范围，主控核对原表与需求，补齐 B4 至 B11 各字段含义后复核答复“模板字段：符合”“版本隔离：符合”“实店前后200无版本、待核对，模拟表422”。其余分项答复“自动比对：符合”“改参/调权符合”“兼容：符合（本地）”。两阶段核对仅限本机开发范围，原有跳过项不计全量通过。
- 后续需独立定稿中的档期、阶梯、参加和排除清单。填表后经业务人员在 P3 确认才能由 P4 判断实店是否漏配或错配。商家排除证据与档期内启用状态未核实，不给整场通过结论。
