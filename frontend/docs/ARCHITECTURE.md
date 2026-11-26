---
document_id: OPS-PORTAL-DOCS-ARCHITECTURE-MD
title: "应用架构与职责"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-19
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

# 应用架构

员工管理通过 Core 员工 API 提交 UAC 登录名，并以员工 ID 读取绑定状态。登录名只在表单内存和提交请求中使用。首次绑定及其权限判定由 Core 执行。

平台生命周期兼容：真实 vmuser 用户/组固定 700，禁止密码登录；`deploy/portal-sit-sudoers` 只允许已观察 Portal/SIT 日志初始化命令及固定路径，禁止通用提权。BEE 通过 sudo 执行初始化，Nginx 持续以非 root 运行。`deploy/ops-portal` 是命名 PID 1 入口，将平台针对 ops-portal 的 TERM 转发为 Nginx QUIT 并等待，保留启动失败和正常退出码。实际平台 hostPath 权限由 SIT 验收确认；不改 Core、共享模板或“标准镜像”开关。

遵循中央V1.1和ADR-019：Portal统一前端，Core Go公共后端，P1-P4独立业务后端。无新增数据库/服务。

浏览器→同源HTTPS静态前端→/api/core/v1→Core授权/数据；未来P1-P4通过各自契约接入。开发代理仅loopback，生产Nginx由公司维护。

展示组件复用：LoginPage 与已登录欢迎页使用同一 HeroPage / galaxy；两页共用随包的 26 个展示 Logo。星场与员工可访问的品牌目录独立。登录调用既有 AuthProvider.login，错误检查仍由 refresh 驱动，UAC callback 不变。品牌工作台暂停并隐藏 WorkspaceStars，其他启用粒子的内部页面仍使用原渲染器。登录页与欢迎页均移除右下角暂停、重播和提示文字，保留自动旋转及减少动态效果偏好。粒子进入后台或欢迎页时暂停，减少动态效果时静止，卸载清理帧请求及监听。共用顶栏网格取消居中最大宽度限制；工作区与管理区共用 sidebar/selected/hover 色彩变量与象牙白/珍珠灰功能面板。

frontend/src/App.tsx：路由、首屏状态和管理员访问边界。Core 登录回调到根路径后进入品牌选择；欢迎页位于 `/welcome`。员工变化时重新挂载认证后的业务和管理子树。workspace：单品牌上下文，切换取消请求/清空应用权限，迟到响应拒绝。api：固定同源路径、Cookie/CSRF、分页、错误与UNKNOWN。admin：原生表单和数据表，写入后自动读回，版本冲突保留输入。HTTP 202 进入 UNKNOWN 锁定分支，自撤超管后通过本人 /me 刷新管理导航与路由权限。品牌选择器仅在已加载授权时显示项目数或空状态。管理页当前限超级管理员，不声称完整委托管理员支持。

整改增量：BrandWorkspace的品牌目录与当前品牌应用/权限各持独立请求状态，渲染按员工/品牌/重读代次核对scope，避免effect清理前展示旧数据；AbortController与序号拒绝迟到响应。目录和授权均成功且品牌在目录中才评估业务入口。列表和深链接要求有效应用及匹配应用、板块、具体操作的当前授权。ApiError只消费脱敏错误字段和严格boolean retryable；该元数据不驱动请求重放。现有品牌组件、DOM主体、CSS和动效引用保持，仅增加两类独立加载/错误反馈。

原型组件和CSS迁入frontend，文件hash来源见prototype-baseline.json。DOM/动效参数尽量原样复用；身份和数据源替换。Core品牌id替代原型code；未知品牌Logo用文本fallback，不猜品牌映射。

运营看板和工具包仅保留界面/交互，生产路由禁用旧后端请求和发布动作；数据归属/正式契约待确认。P1-P4入口只表示授权目录，不表示业务实现。

tools/core-fixture为本任务独立合成测试工具：从固定Core归档构建普通SessionIdentity服务，加测试OIDC和SQLite/MemoryVault。tools/ui-lab单独服务合成交互，不属于生产入口或业务事实源。

管理中心的品牌和员工列表可就地展开查询。`api/management.ts` 按 V1.1 校验实际关系字段及员工和品牌边界。`useManagementRead` 管理页面独立的读取状态、取消、结果范围及一次性 Cursor。应用名称由独立目录提供，成员有效性由 Core 的关系投影提供。前端发现父子读取得到相互矛盾的有效状态时提示复核。管理读取当前沿用超级管理员入口。

OperationGuard 挂载于认证提供者内部、路由之外，按当前管理员身份共享写入门禁。PR #7 使用标签页内的最小会话记录和 Core 原有只读接口恢复。该记录按员工和标签页隔离，兼容恢复依赖原标签页记录仍可读取。

## 星系主题与入口

认证后页面共享顶栏与时钟。品牌工作台、品牌工具集和管理中台使用无星点的象牙白工作区。品牌工作台按当前身份读取 Core 的管理目录或授权目录，搜索使用同一目录接口的 `q`。选中品牌后独立读取业务授权。品牌工具集展示使用指南、运营客户端和 Chrome 扩展三张卡片，并以品牌筛选器及双行 Logo 墙展示 Core 返回的品牌，点击品牌进入工具详情。管理中台将原有管理路由组织在可展开的菜单分组中。审计页并行读取 Core 汇总、最新失败和普通明细，分别维护请求状态。标签页隐藏和页面离开时清空内存中的审计结果，恢复时重新发起受保护读取。数据和图片入口归入管理员的「数据与资源」。

## 本人操作回执

启用后，受保护的管理写入和已启用的文件上传由 Core 的员工门禁、持久回执和确认状态承接。Portal 的 `/operations` 位于有效员工导航中，可在自撤超管或新会话后读回。Portal 沿用同源 HTTPS 和 Core 会话。旧标签页守卫继续服务兼容模式、未接入回执的上传和短期下载授权，并在启用回执后保留旧操作锁。新写入须同时通过本标签页兼容门禁和适用的 Core 员工门禁。旧结果未知时，管理页提供原业务列表和管理审计的人工核验指引。


公司构建使用根 Jenkinsfile；构建源为公司 GitLab，执行者为 BEE/Jenkins，通过公司 NVM 显式选择主机 Node 24。前端测试、Vite、静态包及容器上下文包归档后，由 `tools/bee-build-image.sh` 构建静态运行镜像、隔离验证、推送公司 runner 通过 `PORTAL_IMAGE_REPOSITORY` 注入的批准镜像仓库（源码 SHA 前 7 位 tag）并记录 push 返回的 digest；不执行上传后检测。此入口不构建 Core、不新增业务后端或网关，不执行 SFTP/版本登记/部署，运行路由仍由公司维护。实际结果见 [构建目标卡](PORTAL_BEE_BUILD_V1.md)。

静态容器：根 Dockerfile 只复制同一源码构建的 `frontend/dist`，基础为公司 `ic/nginx:1.29.1` 的固定 digest（见脚本）；默认 UID/GID 700:700 监听 8080，也适配 SIT 实际的 UID 700 / GID 0。PID/临时文件写入 UID 700 独占的 `/tmp/portal-nginx`（0700），构建校验后删除 PID 残留。日志写 stdout/stderr，停止信号为 SIGQUIT。`deploy/nginx.conf` 提供 SPA 回退和静态存活检查 `/customize_health`。公司入口终止 HTTPS。在 SIT，Portal 将 `/api/core/` 的原始路径和查询转发到 Core 服务，随集群 DNS 更新 Pod 地址；其他未配置的 API 返回 503 JSON，不能被 SPA HTML 掩盖。健康路径不证明 Core、UAC 或业务就绪；镜像推送不代表集群路由或部署已经完成。

## 碧柔复查试点

BrandWorkspace 在已授权的碧柔 P4 应用路由内加载复查工作区。P4 持有标准、任务、执行与业务结论、文件关联及补传状态。Core 持有会话、下载授权、文件内容与超管任务统计入口。Portal 通过同源代理消费两个服务。管理中台按来源读取 Core 汇总，员工在本人任务详情领取两份下载授权。P1 字段映射仍由报表后端读取。


网页复查在员工选择工作簿后计算摘要，向 P4 建立任务，用当前会话绑定 Core，并经 P4 把原表写入 Core。P4 返回 Core 文件引用及映射预览。Portal 按员工、品牌、应用保存恢复所需的标识。员工点击开始后，P4 冻结该任务的预览并按任务派发。员工电脑运行的程序及 Chrome 扩展由品牌工具集通过同源 Core 文件接口分发，Core 核验员工权限并读取其管理的 NAS 安装包。Portal 展示 P4 返回的来源和进度，文件下载沿用 Core 的短期授权。

首批试点共用品牌工作区的开通和授权判定。ANF/HCO 活动复查与 BAPE 价格核验使用 P4 v1，碧柔 P1 日报通过同源 `/p1/` 进入 P1。SIT 中两条路径转发到同一共享业务 Service。BAPE V24 目录和下载经 Core 按品牌与应用授权。

### 跨电脑复查接单

ANF/HCO 和 BAPE 复查页面读取 P4 管理的任务、进度及结果。员工可在任何获准电脑使用原工号访问。Core 按品牌应用范围确认短期授权可用后，Portal 才为有执行权限的待领取任务提供本机协议链接。员工在同源确认页发起授权，Windows 执行程序持有验证值，并从 Core 领取当前任务所需的授权。Core 检查员工与任务范围并管理租约，台间切换不改变任务标识。任务与凭据继续由各自服务管理。
