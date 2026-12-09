# 腾讯有数平台数据字典

进度：80%（8/10 节点 VERIFIED；公司交付与SIT待完成）

## 任务卡
- 目标：管理中心既有 /admin/cockpit/dictionary 提供腾讯有数平台字典；不展示品牌、不操作真实品牌数据。
- 包含：正式资料核实、不可变版本存储、管理员读取接口、平台/数据集选择、搜索/详情、本地与SIT验收。
- 排除：品牌测试/映射/公式、业务取数、生产发布、权限扩大。
- 授权：用户本轮明确授权实施并要求核实SIT；公司写入按现行交付规则核实具体对象和触发器。
- 基线：本轮 git ls-remote 经已存在本地代理核实 main=56ef7747e83011117529cf6afb1a9a1477044148。独立工作树，不触碰原工作区删除/新增文件。
- 调用链：Portal → Core管理员读取接口 → 随构建固定的版本化平台元数据；无Functions/真实品牌数据调用。

## 节点
1. VERIFIED 规则/远端/工作区核对及独立工作树。
2. VERIFIED 官方新版metrics资料核实：今日概括/核心指标各5项，未披露类型和独立单位保持null；key为官方原名，不声称API查询键。
3. VERIFIED Core内版本化嵌入JSON、历史空版本及SHA256防覆盖回归。
4. VERIFIED 独立管理员只读接口；权限重核、拒绝品牌/未知参数，基础平台模式可用。
5. VERIFIED 原管理中心入口去品牌依赖；浏览器重载只见me和platform-dictionary请求。
6. VERIFIED 搜索、数据集/历史版本切换、详情、空数据、错误与恢复，键盘正常。
7. VERIFIED 字典专项、基础模式回归、前端625通过/12跳过、类型/构建、治理与边界、33项脚本测试；全量后端非全绿，见下。
8. VERIFIED 原生独立实际Diff复审无阻断；真实Core+合成OIDC浏览器测试，1366/1440/1920、390窄屏及深色偏好截图完成。深色偏好仍沿用现有浅色系统，不宣称新增深色主题。
9. IN_PROGRESS 固定产品SHA、GitHub PR集成与逐文件公司包。
10. BLOCKED 公司写入会投递BEE事件，有效自动构建/部署规则未完全核实；未执行新版SIT部署。

## 分工
- 主控：frontend及根docs、联调与验收。
- sources：只读正式资料核实，不操作真实数据。
- delivery_check：只读存储/架构与SIT交付授权核查。
- backend：独立worktree，只改backend，实现接口/版本及测试，主控统一合并。

## 状态边界
DONE只代表操作完成，VERIFIED才计入进度。暂未构建、提交、发布或验证SIT。

## 本轮实际证据
- 证据根：C:/Users/18092/ego/tencent-dictionary-20261209/；browser-checks.json、browser-recovery.json、5幅布局截图、frontend-tests-bounded.txt、build-final.txt、backend-base-tests.txt、backend-core-failures.txt。
- 字典backend原提交d698f9e、生成器修复c74a929；主控已cherry-pick。OpenAPI生成器专项通过且连续生成字节一致。
- 全量后端17项失败：14缺未跟踪bee-sit配置，1缺历史BAPE清单，1基线Envelope固定摘要不一致，1通知测试全量503（隔离复跑通过）。未复制公司配置、未改历史业务修复。
- 原始公司当前现场（本轮只读）：Core025d928 / BEE105 / SIT任务1044752，Portal e4f03a5 / BEE84 / SIT任务1044724；均两副本Ready。它们是其他并行交付，非本次字典成果。新部署前须再次核对漂移。
- 公司真实触发：两仓push及MR hook开启、分支过滤null，会向BEE投递事件；Jenkins控制器config.xml证书协议错误后已停止，有效入队和自动部署规则UNKNOWN。
- 公司固定源码只读目录D:/AI_DEV/tmp/tencent-dictionary-company-readonly-20261209-1635；目标七个旧文件与任务起点均不同，须三方合并保全AF/HCO与已发布审核。公司包在证据目录company-package。
- 授权边界：本轮实施和核实SIT已获用户明确指令；governance/zh-CN/remote-delivery-policy.md要求公司写入影响不确定时阻断，并逐仓确认副作用。需要在可审文件包完成后一次说明事件投递/构建/镜像/SIT更新及回退，不以A24旧批准覆盖新业务。
