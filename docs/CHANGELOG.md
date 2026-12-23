# 变更记录 / Changelog

## 2026-12-23 · 公共工作站前端拆分（工作分支候选）

P1–P4 保留通用应用目录。工作站不再加载固定品牌的任务表单、专属作业列表和授权链接。任务详情、预览和派发记录按当前范围核对。多个窗口不能用新请求覆盖待确认的原操作。测试覆盖了授权撤销、切换品牌、模板服务中断、跨窗口核对和提交前后中断。旧页面与测试可从[移出前版本](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src)追溯。

## 2026-12-23 · 合并前本机强制验收（工作分支候选）

GitHub 构建与测试改为手动触发。沿用原工作分支和 PR，合并前按[本机验收要求](CORE-GOVERNANCE.md)核对同版零品牌、兼容性和全范围回执，保留独立验收与复审。公司流水线、权限、跨项目限制和发布流程不变，真实业务仍在获准的 SIT 单独验收。

The candidate makes GitHub runs manual. Before merging the existing branch through a PR, check the same version locally for brand-specific content, compatibility and receipts across all scopes. Independent acceptance and review remain mandatory. Company pipelines, permissions, project boundaries, release procedures and separate SIT acceptance stay in place.

## 2026-12-23 · 公共插件 0.2.8 打包候选

下载页只提供公共扩展。旧品牌插件、模板和静态图标可按原提交追溯。纯中台可通过原有接口读取本人扩展登记。入口和打包清单已更新，业务源码、完整镜像和公司环境仍待核验。

## 2026-12-23 · 中台与插件公共包 0.1.0 候选

两份[独立软件包](../sdk/README.md)可在本地安装。中台包封装浏览器同源调用，插件包提供设备登记、连接和版本核对。保留线上服务、分发包和原有登记。完整主线核验检查固定提交的文件名、文本和归档内容，未核清的二进制也会阻止放行。

## 2026-12-23 · 中台治理首批工作分支

从[仓库首页](../README.md)可查看中台项目职责、调用方、品牌范围和检查入口。新增改动边界和回执一致性检查，GitHub 仓库验证与真实业务验收分开记录。未改业务服务、公共 SDK、插件安装包或公司环境。

The working branch adds a Core inventory and checks for change scope and receipt consistency. No runtime or deployment change.

## 2026-12-22 · RAPIDO 常规促销与优惠券（中台源码候选）

配置工作台可按活动编号确认满减或满件折标准。复查工作台可通过员工插件只读取数，核对设置、商品范围和品牌，重开时保留原版本和差异。排除清单等证据不足时仍待核对。优惠券立即任务可逐单指定本人浏览器，保留人工复核和归档。原本机流程保留。未部署，未修改商家后台。

## 2026-12-22 · BAPE 店铺 22 核价（源码候选）

在原创建任务入口上传目标价表，核对编码与价格列后确认。浏览器插件从已登录的智慧商城采集全部商品及规格，中台按原规则核价，不修改商品价格。导出期间清单变化或原件明确被拒时，中台核实停止和签收后显示失败原因。回执待确认时请保留原单，切勿重复导出。尚未发布或实店验收。

## 2026-12-22 · RAPIDO 常规促销多场复查（本机候选）

在原工作台按编号选择获准的满减或满件折活动。每场独立确认标准，复查时自动读取本场最新设置和商品，列出差异及采集时间。仅有品牌汇总或未核实排除清单时，保留待核提示。原单场快照、独立报告、手工预览和本地模拟继续可用。商家后台只读，未上线。

## 2026-12-21 · RAPIDO 常规促销标准文件与自动比对（本机候选）

仅限登记的 RAPIDO 与 BEANPOLE 共用活动。配置工作台可预览 Excel，操作人员确认后在本机保留版本。复查工作台自动对照启动时的实店快照，列出档期、优惠、设置和货号差异。尚未收到独立定稿，待填项留空。商家排除清单尚未单独核验，整场待核对。本机确认不代表平台审批，不修改商家后台，未上线。

## 2026-12-21 · RAPIDO 常规促销实店只读复查（本地候选）

在复查工作台查看一场 RAPIDO 与 BEANPOLE 共用的满件折活动。两品牌已选商品一起核对，报告列出采集时间、档期、阶梯、商品数量与十项常规设置。缺少同场正式确认版本，整场待核对。满减尚未实店核验。未修改商家参数，未接入管理统计或上线。

## 2026-12-21 · RAPIDO 常规促销版本与复查（本地模拟）

在配置工作台预览满减或满件折后，可确认本场标准，模拟校验、配置并读回。复查工作台按所选版本重新读取模拟商城，列出差异并保留历次结果。版本和历史随本地服务结束清除。原有调价与促销时段、上架前、上架后、优惠券四类复查保留。未接入管理统计，未变更正式授权，未上线。

## 2026-12-21 · RAPIDO 常规促销（本地候选）

在配置工作台选择 RAPIDO 后，可填写档期、粘贴满减或满件折阶梯，按全部商品或指定货号预览本场标准。草稿仅供核对，不保存、不修改商城活动。正式确认和后续复查见[开发规划](RAPIDO_PROMOTION_REVIEW_PLAN.md)。原有四类复查保留，线上授权不变。

## 2026-12-20 · 数据字典标准演示（门户候选）

管理中心的「数据字典」默认展示收录总览。字段每出现一次计一条，同一平台内编号相同的字段只计一个。平台字段库保留历史版本、字段来源、原文说明和待核实范围。品牌字段设置提供两个示例，可修改或复制单个字段，刷新后恢复。真实品牌数据、权限和服务端接口不变。部署与实测另行记录。

## 2026-12-17 · AF 和 HCO 活动复查（本地候选）

员工数字工作站 0.2.0 在已有先锋工作台后台读取商品和同期活动。建单后可关闭弹窗，如果关闭整页，需保留另一个已登录的新版中台工作台。支持取消、恢复原任务及从执行记录查看差异。展示标签的独立有效期和优惠能否叠加仍需确认。

## 2026-12-16 · 复查启动和停止确认（待现场验收）

工作台按原任务显示排队、等待登录或授权失效。AF 等待促销列表稳定后再读取，HCO 复用已核对的首屏并核实末页。BAPE 接单前检查本机配置，等待本人登录。确认未导出且采集已停止后，系统保留失败原因并释放占用。管理中心可分别核实店铺和员工机状态。

## 2026-12-16 · AF 复查异常中断核验

新增 Windows 停机核验工具和签名校验模块。核验只针对获准恢复的单次执行，绑定本机完整启动记录、任务、末次心跳和服务端核验时间。未核实停止或清理时继续保留店铺占用。此条记录源码变更，现场结果以部署和执行记录为准。

## 2026-12-15 · 飞书关联与通知本地候选

五品牌任务支持按权限选择接收人、本人登录提醒、结果卡片、发送记录与重试。员工详情支持核对和撤销。未改真实绑定或线上版本。

## 独立维护响应与 Portal 恢复检查 / Maintenance responder and Portal recovery

增加[独立维护程序](../backend/docs/API_CONTRACT.md#maintenance)和 Portal 维护提示。维护期间拒绝业务请求，恢复时重新检查身份和工作范围。GitHub 自动检查维护程序的依赖、编译结果和已知漏洞。本次交付不切换环境，也不变更迁移或版本登记。

A standalone Go responder rejects business requests during maintenance. Portal checks session and scope before restoring the workspace. This change does not deploy the service or run migrations.

## 2026-12-15 · Rituals 新品核价（源码候选，未发布）

员工在工作站选择品牌 PDF、核对页码及商品标准。统一员工端只采集两个渠道的必要字段，中台核价后提供款号和规格差异、原文、历史及明细导出。已有五品牌配置仍可单独运行。本次未改数据库、公司配置、安装包版本或下载清单。

## 2026-12-15 · 计划维护与恢复 / Planned maintenance and recovery

新增[交付标准](../governance/zh-CN/remote-delivery-policy.md#maintenance)，规定维护响应、任务排空、独立续登记、恢复及回退验收。仅更新规范，未改变运行环境。

The [delivery standard](../governance/en-US/remote-delivery-policy.md#maintenance) now covers maintenance responses, draining, isolated renewal, recovery and rollback checks. Documentation only.

## 2026-12-15 · 版本与管理中心覆盖核查 / Version and reporting review

员工机源码与负责人确认的安装包为 0.3.1。Portal 下载解析及构建校验仍指向 0.3.0。新增[功能接入清单](ADMIN-COVERAGE.md)，区分操作审计、任务派发、业务统计与运行监控。未变更程序、分发清单或环境。

Client source and reported installer are 0.3.1. Portal still pins 0.3.0. Documentation only, with no deployment claims.

## 中台发展方向与运行架构 / Platform direction and runtime

[中台总览](PLATFORM.md)说明业务分工、执行位置、数据归属及交付路径。首页、AI 开发入口和任务卡已关联。仅更新文档，不改变运行行为或发布状态。

The overview now guides onboarding and architecture updates. Documentation only.

## AF/HCO 一次确认执行（本地开发，尚未发布）

员工可自行开启登录后后台运行。确认创建时选择本人已绑定且在线的电脑，立即任务进入队列后由指定电脑接收，定时任务到点后接收。看到登记成功后可关闭网页。电脑需保持联网，员工机和登录授权需有效。停用、退出或更换设备后不会自动改派给其他电脑。

## AF/HCO 员工机与飞书提醒（待 SIT 验收）

打开员工机后可查看运行状态和版本。执行中关闭窗口会最小化，结束后可退出。授权页会自动显示复查进度。

勾选飞书提醒后默认选中本人，也可搜索并添加有权限的同事。所选员工会收到任务提醒和最终结论，任务本人可登录工作站查看结果文件。

## AF/HCO 读取原表（待 SIT 验收）

原表已解析但尚未归档时，再次点击“读取原表”可继续原草稿。归档期间可以先选工作表、价格标记和筛选列。

## AF/HCO 原表下载（已在 SIT 验证）

员工和管理员下载大原表时，系统分段接收并核对整份文件。文件不完整时会提示重新下载，无需重新执行复查。

## AF/HCO 员工端领取复查任务（已在 SIT 验证领取）

修复员工程序在等待批准时被拒绝的问题。重复领取时核对首次签发的数据来源，避免把合成验收结果当作真实采集结果。

## 腾讯有数渠道导出字段补充（待SIT验收）

平台字典补充渠道报表的425条后台模型字段配置，二级渠道明细表24列与业务导出逐列同序核对，可按名称和模型编号检索并查看来源。导出列与模型记录分开展示，保留历史版本；新增报表口径原文，对同名公式冲突保留原文并提示，不自动套用。BBI订单出入库明细的导出来源仍待核实。

## 2026-12-11 · 修复原表预览保存后的错误提示（SIT本人合成链已验收）

预览结果在保存前统一为实际传输的数据格式，避免原表范围已保存却显示服务不可用。保留同一准备任务、原件和摘要、严格回读校验、冻结准入及容量限制。SIT同一合成任务的新预览保存、冻结、排期、本人飞书接收与正式接口取消均已核实；不代表本人已读、真实采集性能、客户端或完整页面10秒响应已验收。

## 2026-12-11 · AF/HCO准备流程联合适配（待联合验收）

复查准备沿同一任务保存原件、筛选和确认，确认冻结后才允许派发或排期；准备草稿不进入正式复查列表。保留已有任务兼容、本人提醒、其他品牌入口和管理中心平台数据字典。联合版本尚待完整构建、SIT页面与业务验收，未证明真实复查耗时达标。

## P4 三品牌接力候选（未发布）

- BAPE拆分员工采集与Functions原算法核验，拒绝三品牌客户端自报业务结果；Rapido及Columbia接入原计算器、原确认与任务恢复。
- 管理中心P4详情接入品牌范围任务、分页、全量统计和实测耗时；缺失或不可信数据保持未知。
- 员工任务补齐逐项差异和判断依据、优惠券有效期核查；上架前后可记录“已处理／特殊要求”并取消，保留原核对结论。哥伦比亚采集可停止并从原任务继续；优惠券人工复核报告随修订保存，初次及历史文件保留。
- 上架前可按原三列表和规则在中台生成加工表，预览、下载或用于同任务复核，原人工加工表路径保留。
- Rapido及Columbia在采集停止、专用浏览器确实关闭并取得中台确认后才结束任务；断线时保留原任务和确认记录，状态不明不重复采集。原客户端启动入口继续支持，启动前保留原数据保护检查。
- 尚未完成设备桥接、正式镜像及客户端、真实店铺和SIT联合验收；此候选不代表上线。

## 2026-12-11 · 飞书提醒关联登录员工（待 SIT 验收）

普通员工创建任务勾选飞书提醒后自动使用已核实的本人账号；超级管理员可以搜索并选择员工。复用现有接收绑定表，不新增表或字段；后端仍核对员工当前业务权限，未绑定、绑定异常和跨账号状态均不得发送。旧验收应用保持停用；本条不代表 SIT 已发布或真实送达。

## 2026-12-09 · 移除缺失交付技能门禁

按负责人明确要求，移除本项目对 software-delivery-control 安装和版本核验的强制门禁，同步 AGENTS.md 和 UI.md。开发流程、测试、必要独立复审、真实环境验收及权限和数据边界继续执行；不修改全局配置。登记本次获准规则修订的 UI.md 摘要并保留原摘要与确认版 Demo，不改变产品布局或业务路径。历史技能验证与任务级例外记录保留其原时间和范围。

## 2026-12-08 · AI新功能开发入口

README补齐八步可执行开发流程：规则与现场恢复、任务卡、隔离分支和协作、完整实现、本地验收和必要复审、PR集成、授权公司交付与真实SIT、证据及收尾。明确已有授权复用、本人认证边界、UNKNOWN和测试层级、交付来源读取HEAD的限制；AGENTS直接引用。沿用既有规则及检查，不增加产品功能、审批体系或新测试流程。

## 2026-12-08 · 清理Core重复历史计划

按负责人要求删除三份已由现行API、架构和数据库说明覆盖的早期计划文档，修复Core README引用并增加docs目录入口。接口契约、Schema、迁移、安全策略、验收和历史证据保留，Git历史不重写。原构建文件映射保持原字节，文档维护仅以精确路径、原对象及变更后对象单独登记；不重新构建或部署原已验版本。

负责人同时要求弃用无用支线。README增加开发历史与分支用途，记录全部可见远端和本地命名分支；完成分支退役，过期三目标方案退出开发入口并关闭旧PR #4，原生源码参照和AF/HCO在研现场保留。不删除分支、提交、工作树或未提交内容。

## 2026-12-08 · 完整Demo与项目README入口

将负责人确认的离线Demo按原195,013字节纳入docs/design，保持员工与管理中心内嵌页面、样式和交互原样，固定摘要并在治理检查中防止静默替换。UI.md沿用已批准版本。README重整为产品定位、基础能力、已验快照、历史代码、运行验证、后续开发及文档入口；明确已验基础版、最新主线和未合并在研模块的区别。本次未改变产品页面、API、公司仓或运行环境。 / Preserve the approved demo byte-for-byte and organize the project entry point around the accepted foundation, retained legacy assets and subsequent module delivery.

## 2026-12-08 · 固定基础建设第一阶段与后续开发边界

记录2026-12-07基础范围24/24真实SIT验收快照（Core93、Portal71、员工机基础连接），固定源码/镜像/证据/UI摘要。新增组件职责、历史Functions隔离、单模块交付任务卡与基础回归要求，并在开发入口引用。历史“未部署”条目保留其当时状态；本次仅工程治理，不改变运行接口、数据库、授权或部署，不代表生产发布。 / Pin the accepted foundation milestone and subsequent module rules; this governance-only change does not modify runtime contracts or grant environment permissions.

## 2026-12-07 · 员工机基础连接候选（尚未部署 SIT）

员工机客户端和安装程序统一使用原 RSC 标识及确认版蓝白样式，补齐帮助、下载和本人设备确认页面；实际安装、重启、卸载保全以及桌面和小屏布局已在本机核实。下载仅接受固定版本、路径和摘要的安装包，当前 Windows 候选未签名。设备身份只允许读取本机状态和发送心跳，不获得品牌、应用或任务执行权限。

公司 Core #93、Portal #71 及兼容关闭回退版 Core #92 已实际构建并入库，源码、文件模式和镜像摘要记录于交付清单。此次候选尚未执行 0025 增量、真实设备签发或上海 SIT 切换；历史 Functions 保持隔离，既有数据和运行权限未改。

## 2026-12-07 · 工作总览与确认版demo对齐

恢复任务页签的独立数量、下划线、留白和首页功能块比例；应用筛选使用统一控件并纳入搜索区，保留筛选能力，空应用目录不显示无效下拉。按负责人要求移除员工侧“品牌范围”冗余文字，品牌选择及授权不变。帮助菜单补“员工机客户端”入口；下载页明确提示SIT安装包未发布，不分发本机模拟安装器。仅Portal显示和导航变更，不调整Core、员工授权、数据库或历史Functions。

## 2026-12-06 · 独立基础平台合成验收候选

按负责人批准的 A23 基础范围新增封闭确定性验收应用，复用任务、排期、事件、回执与本人通知；员工入口沿用已确认弹窗和详情样式，不连接真实品牌系统。创建任务和可选通知同事务登记，结果未知只核对原请求，明确未生效须核验回执并保留原记录后才可调整。默认不启动执行，历史 P1–P4 门禁保持。当前为本机开发候选，真实数据库、通知及上海 SIT 验收另行记录。

## 2026-12-06 · 工作站品牌图片

按负责人明确的小改动，员工工作站与管理中心使用欢迎页原有 RSC 标志，品牌范围选择加入已有品牌图片。保留品牌标识与服务端授权；本机验证和上海SIT交付分别记录。

## 2026-12-06 · 基础平台统一源码 / Unified base-platform source

GitHub 实测发现既有生成接口文档漏记执行显示名称、通知与取消接口，以及回执结果中的执行编号；现按未改动的 Go 生成器追平，并同步公司 Core !54 / BEE #76。基础容器验证同时修复严格临时目录权限下 Nginx 非敏感配置不可读的问题，保留原失败及 0600/0444 正反验证。未改页面、Go 运行实现、真实数据库或 SIT 配置。

按内容及文件模式同步已验 Portal ef1fa8e0、Core 9fc78f15，保留历史 Functions、全部旧迁移和 GitHub 独有工具。公司受控运行配置与历史发布制品不导入；来源清单绑定公司 Core #74、Portal #66 的实际源码与镜像摘要。此项只完成源码与构建交付，真实数据库升级、UAC 首登和 SIT 部署另行验收。

Import the verified Portal/Core application sources by Git blob and file mode, retaining historical Functions, migrations and GitHub-only tools. Controlled runtime profiles and release assets are excluded. The source manifest binds the company builds and image digests; database changes and SIT runtime acceptance are separate.

## 员工使用反馈

员工可在工作站提交使用问题与改进建议，查看自己的处理进展。员工可选择具体品牌和应用，也可提交工作站通用反馈。管理员可在管理中心查看反馈对象、回复并标记处理状态。


## 节点 6 后续 · 执行耗时与品牌数据字典

员工可在任务详情查看已记录的耗时；管理员可在效率分析查看有效样本。数据工作台和管理中心可按品牌权限查询数仓字段及口径。公司测试环境交付、数据库迁移及回退继续单独验收。

## 工作站整体验收

员工总览按品牌展示已授权的日报、素材自动任务和复查。碧柔复查支持以当前员工和原任务绑定预约执行。管理驾驶舱保留统计来源与覆盖范围提示。本机入口分别为员工工作站和管理员综合驾驶舱。

## 数字工作站节点 3 · 本机候选

员工可以按授权进入日报、货号素材查询、价格和排序预览、碧柔复查。个人记录可打开原日报、查看已归档报数、续办未完成归档的报数任务。公司服务接入及正式业务样本尚待联调。

## 2026-12-02 · 数字工作站碧柔复查

节点 1 已验收。员工可在碧柔品牌下创建复查、核对机制表、跟踪执行并查看归档结果。执行记录和重新登录可返回同一任务。节点 2 已提供本机合成验收入口。综合驾驶舱、业务运行和品牌运营读取 Core 今日任务统计。本机合成复查在这三个入口共用同一份任务记录。

## 2026-12-01 · GitHub 同版本构建 / GitHub builds at one revision

拉取请求使用同一份拟合并源码构建并跑整站联调。合入主线后重新执行三个组件的检查，并用 Core 公司打包脚本构建、核验二进制与版本。通过时生成包含三模块源码树的回执。GitLab 交付核对时，使用与待交付主线提交一致的成功回执。回执记录 GitHub 构建结果，公司构建在各自环境单独登记。

Pull request jobs build and run system integration at the same proposed merge revision. The main branch runs all three component checks again, including the Core company packaging script and binary verification. Passing runs record the exact source commit and the three component trees. Use the successful main-branch receipt for the revision selected for the GitLab handoff. Company build results are recorded separately from GitHub CI.

## 2026-11-27 · 本地组件交付与远程访问 / Local component delivery and remote access

登记 Windows 开发与服务器终端只读规则、三个独立公司仓的本地交付 SHA、文件映射与 BEE 触发证据。Functions 增加按目标核验离线输入的选项及原公司脚本适配补丁。337 项依赖 SHA256 核验通过；公司构建与镜像交付仍待批准。见[本轮报告](REMOTE_ACCESS_AND_COMPONENT_DELIVERY_REPORT.md)。

Recorded three Windows-prepared delivery commits, file mappings and observed trigger evidence. Added target-scoped offline verification and a patch for the corporate Functions builder. All 337 package checksums matched. Corporate build and publication require independent authorization.

## 2026-11-27 · 合并后稳定性检查 / Post-merge stabilization

登记 PR #1 合并基线、ADR-024 主线及三目标构建状态。新增七仓逐文件核验，复核 1,298 条映射及后续 34 处路径变更。修正 Portal/Core Jenkins 模块路径和 Functions 正式配置选择，新增试点离线制品 SHA256 预检。八项品牌、权限和审计定向测试通过，337 项试点包哈希通过。四域正式镜像和 SIT 的外部前置条件详见[稳定性报告](POST_MERGE_STABILIZATION_REPORT.md)。

Recorded the PR #1 merge, registered ADR-024 and the three build paths. Verified the original 1,298 mapped files and 34 subsequent path changes. Corrected Portal/Core Jenkins module paths and Functions profile selection, and added an offline package preflight. Eight targeted brand, permissions and audit tests passed, as did all 337 pilot package hashes. The [report](POST_MERGE_STABILIZATION_REPORT.md) records the remaining four-domain release image and SIT requirements.

## 2026-11-27 · 四域启动检查 / Four-domain readiness

托管运行已构建三个镜像，Core 的四域授权均返回 200，首次 P1 员工请求返回 502。验收入口现在逐项检查 Portal 上游，并等待 Functions 内四个域全部就绪后才执行员工用例。浏览器按品牌匹配 P2 身份请求。

The integration gate now checks both Portal upstream responses and all four Functions domains before running employee checks. The browser verifies the brand-scoped P2 identity request.

修复就绪检查后，P1–P4 的员工接口用例全部通过。Chrome 的 P2 查询返回 200；浏览器回执现在按同一请求 ID 核对线上传输的品牌、Origin 与 CSRF 请求头。

The employee API journey passed after the readiness fix. The P2 query returned HTTP 200 in Chrome. Its receipt now checks the actual request headers by network request ID.

## 2026-11-26 · 同提交系统验收 / Same-commit system integration

增加 Linux 三容器集成入口、仅用于验收的 P2 同源路径、临时 Core 合成身份与四域权限，以及无敏感会话值的运行回执。本地原生 Core 已实测两组工作区凭据的正向读写与跨域拒绝。最终同提交验收结果由 PR 的 `Same-commit system integration` 检查绑定。

Added a three-container Linux integration entry, an acceptance-only same-origin P2 mount, temporary Core accounts and domain-scoped grants, and sanitized run receipts. Native Core exercised both workspace credentials and denied cross-scope access. The PR check binds the combined result to its tested feature SHA.

## 2026-11-26 · OPS_PLATFORM_V2_MONOREPO_MIGRATION

建立私有目标仓，登记 ADR-024、七仓来源及三容器职责的迁移文档。七个隔离 Git 镜像通过连通性检查。目标分支保护返回 HTTP 403，生产部署及业务运行尚未验证。

Created the private target repository and documented ADR-024, the seven source repositories, and the three deployment responsibilities. All seven isolated Git mirrors passed connectivity checks. Branch protection returned HTTP 403. Production deployment and business workflows remain unverified.

迁入 Portal、Core、P1/P4 共用入口、独立的 P2 后端与界面、P3 只读预览。增加基于路径的 GitHub 检查和 GitLab 子流水线。P2 前端候选变化同时选择 Functions 检查。源仓历史和工作树可按来源登记核对。构建包和现场配置通过受控位置提供。

Imported the Portal, Core, shared P1/P4 entry point, separate P2 backend and UI, and P3 read-only preview. Added path-selected GitHub checks and a GitLab child pipeline. P2 candidate UI changes also select Functions verification. Source history and working copies can be checked against the source registers. Runtime packages and site configuration are supplied separately from controlled locations.

Windows 独立验证中，Portal 284 项测试通过。Core 默认套件 346 项通过、8 项跳过，另用受控配置单独通过 3 项固定 SIT 断言。Core 原生二进制在隔离 SQLite 上完成迁移，健康接口返回 200、匿名员工接口返回 401；权限回归核对了 26 个品牌及无分配员工可见 0 个。Functions 合成回归通过 P1 12 项、P2 23 项、P3 10 项、P4 53 项，另通过一项 P3 共享监听器兼容性测试。此前三镜像烟测的 Functions 仅含 P4。当前外部离线输入版本的 Functions 构建及四域运行仍待验收。

On Windows, 284 Portal tests passed. The default Core suite passed 346 and skipped eight. Three site-profile assertions passed separately with controlled input. The native Core binary migrated isolated SQLite, returned 200 on health and 401 on anonymous employee endpoints. Authorization regression verified 26 brands and zero visible to an unassigned employee. Synthetic Functions regression passed 12 P1, 23 P2, 10 P3 and 53 P4 tests, plus one P3 shared-listener compatibility test. The earlier three-image smoke used P4-only Functions. The current externally supplied offline build inputs and four-domain runtime await image verification.

P2 同源 CSRF 七项前端测试通过。新增独立 ANF/HCO P1 日报候选及四项合成测试。

Seven P2 same-origin CSRF client tests passed. Added the independent ANF/HCO P1 daily-report candidate and its four synthetic tests.

接入可选的 P3 只读预览共享监听器和 Portal 本地代理，默认关闭。原 WSGI 与 ASGI 复用同一授权和预览处理。P2 与真实本地 Core 经隔离 HTTPS 代理的 29 项检查通过，使用合成员工和会话。

Added the opt-in P3 shared preview listener and local Portal proxy, disabled by default. The WSGI and ASGI entries share authorization and preview dispatch. All 29 P2 checks against real local Core passed through an isolated HTTPS proxy using fixture employees and sessions.

- 数字工作站节点 1 接入两种角色的独立路由和品牌上下文，保留现有品牌、管理、P4 和登录回跳入口。使用现有 Core 与 P4 读取契约，数据表和写入契约沿用既有定义。 / Workstation milestone 1 adds role-scoped navigation and brand context using existing Core and P4 read contracts.

员工工作站支持查询本人有权查看的平台派发记录；管理中心展示同一来源的派发次数，可按品牌、应用和创建日期核对。重复派发分别计数。Core 复用已有执行记录和权限，本次接口无需数据库迁移。

## 腾讯有数平台数据字典

管理中心现有数据字典入口改为腾讯有数的平台资料目录，取消该页品牌筛选及加载依赖。按栏目与分析入口浏览、搜索页面标签及模型编号，查看逐项定义、来源、待核属性与固定版本。页面标签与模型配置分别展示，相关参考和已匹配说明明确区分；未配置数据源不显示成无字段。独立管理员只读接口随Core版本发布；本轮不包含品牌测试、映射或公式，SIT交付与真实验收状态以本任务记录为准。
