---
document_id: OPS-PORTAL-DOCS-DEVELOPMENT-MD
title: "本地开发与验证"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-19
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

## 公司 BEE 构建准备

A17 页面回归须对照固定新版 Demo 的原图标、完整面包屑与窄屏快捷操作尺寸；新增反馈范围属于负责人明确保留的功能差异，不得为了截图一致而移除。`DigitalWorkspaceShell.test.tsx` 固定员工/管理员导航的图标、顺序、唯一驾驶舱和往返入口。页面尺寸与换行须另用实际浏览器和构建产物核验，jsdom 不作为布局证据。本次仅修前端呈现，README、ARCHITECTURE、API_CONTRACT、DATABASE 的启动方法、架构及接口/数据库契约未变（DOCS_NO_CHANGE）。

用户要求从公司 GitLab 构建，不使用本地生产构建替代。根 `Jenkinsfile` 适配用户提供的前端静态资源 VM 模板：Node 24、pnpm 11.19.0，`frontend` 子目录，frozen-lockfile、类型检查和测试后构建 gzip 包。构建编号与源码 SHA 隔离归档，包内为 `dist/`。BEE #7 已在公司节点使用 Node v24.21.0 / pnpm 11.19.0 通过 26 文件 / 201 项、TypeScript、Vite 和归档；前序默认 PATH 的失败保留为历史。详见 [PORTAL_BEE_BUILD_V1](PORTAL_BEE_BUILD_V1.md)。SFTP 上传、BEE 版本登记、邮件和部署不在此流水线中。

公司 Jenkins 工具链选择：`tools/bee-select-node.sh` 加载 BEE #5 实测存在的 `/service/software/nvm/nvm.sh`，使用已安装的 Node 24，输出 bin 路径，由 Jenkinsfile 传给后续阶段。未安装时列出已安装版本并停止，不使用默认 Node 10，也不安装或切换共享默认版本。pnpm 11.19.0 不可用时通过现有 npm 配置安装到本次工作空间 `tmp/bee-toolchain`（不执行全局安装），并核验版本；该目录被 Git 忽略且不进入静态包或 Docker 上下文。NVM 的加载与选择方式依据 [NVM 官方用法](https://github.com/nvm-sh/nvm#usage)。

CLI 触发公司构建（不在本机编译）：

```powershell
bee build branch list --project rsc-1zu --app ops-portal
bee build run --project rsc-1zu --app ops-portal --branch build/portal-bee-static-build
```

先校对分支和 `nextBuildParams`；当前分支无构建参数。使用 run 返回的构建号查询 `bee build status`，直到终态；日志按实际 `build_id` 使用 `bee build logs --build-id <ID>` 获取。不能因请求成功就声称构建成功，也不因状态查询失败重复触发。公司节点使用已有 registry 认证，不从本机导入或输出凭据。

### 公司容器构建文件

2026-11-19 生命周期适配：容器上下文还包含 `deploy/ops-portal` 入口与 `deploy/portal-sit-sudoers` 权限文件，并记录各自摘要。Dockerfile 创建公司约定的 vmuser=700:700；sudo 仅允许 Portal/SIT 固定日志命令。sudoers 使用固定 Nginx 镜像 sudo 1.9.13p3 支持的锚定参数正则，构建经 visudo 检查。入口以非 root PID 1 命名 ops-portal，将平台 TERM 转为 Nginx QUIT 并等待。公司上传前测试在合成 root-owned tmpfs 中运行原始 postStart/preStop，检查链接、归属、权限拒绝和退出状态；无真实 hostPath、无上传后测试。实际 SIT 运行结果见目标卡，不把本测试视为宿主存储已验收。

`Jenkinsfile` 先编译前端，再用 `Dockerfile.base` 制作静态运行镜像。`ops-portal.tar.gz` 保留 `dist/`，`ops-portal-container-context.tar.gz` 包含基础镜像构建所需的配置和同批次静态文件。两个包由 `ops-portal.sha256` 校验，`build-info.txt` 记录公司源码 `company_commit`、工具版本和双回执开关。

镜像运行检查通过后，同一 BEE 构建会归档 `image-verified.tar.gz`、`image-verified.sha256` 和 `image-result.txt`。经批准发布时，先校验归档摘要，再核对载入的镜像 ID 和 OCI revision 与同一构建的记录。发布记录需要补齐新镜像的 ACR digest 和当前运行镜像的回退 digest。

公司 Harbor 公共元数据已核对 `ic/nginx:1.29.1`：Linux/amd64，digest `sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9`。脚本只拉取该固定 digest，不追随 latest/alpine 浮动 tag、不安装运行包、不读取或复制节点凭据。Dockerfile 使用 nginx、mime.types、sh、chmod、mkdir、chown、rm 和 curl，默认 UID/GID 700:700；配置和静态资源对该 UID 可读。构建阶段检查首页、第三方声明及 `nginx -t`，随后删除可能生成的 PID 文件。运行阶段监听 8080，PID 和全部临时目录位于 UID 700 所有、0700 的 `/tmp/portal-nginx`，日志写 stdout/stderr。`.dockerignore` 只允许静态输出及必需配置进入上下文，不复制整个源码仓库。

分支 `build/portal-bee-static-build` 执行 `bash tools/bee-build-base-image.sh`。脚本在独立 Docker 内部网络使用模拟 Core 验证转发与历史业务拒绝，按 SIT 的 UID 700 / GID 0 检查镜像运行目录、静态文件摘要、健康状态及优雅退出，并复测只读根文件系统。镜像归档、ACR 发布、真实 UAC 和上海 SIT 验收分别记录。

SIT 发布 1032957 曾因 `/tmp/nginx.pid` 权限失败，另有平台附加钩子失败。修复运行目录后 #3 验证通过，但 SIT 1033028 仍因 FailedPostStartHook 终止。#4 真实镜像复现 UID 700 无 passwd 用户、vmuser 不存在。镜像真实用户/限定 sudo 与命名入口适配已在公司 #6 / 1343628（源码 318c0a8）通过完整原始钩子测试；SIT 1033226 成功，两个副本持续就绪超过 5 分钟、重启数 0。实际 postStart 未改且启动成功；preStop 在公司容器验证通过，本次未为验收主动终止健康 SIT 副本。BEE“标准镜像”保持 true；错误申请工单 2997475 已撤回，无需另提生命周期配置变更工单。SIT 重发按用户明确授权通过 Bee CLI 单独执行，不加入 Jenkins 自动部署。

`/customize_health` 检查静态容器存活。页面刷新回退到 index.html，缺失资源返回 404。公司入口处理 HTTPS。BEE 注入 `ENV_ORIGIN=sit` 时，Portal 通过集群 DNS 将 `/api/core/` 转发给现有上海 SIT Core 服务。`CORE_SIT_SERVICE` 和 `PORTAL_SIT_SERVER_NAME` 为经过格式校验的可选覆盖项。匿名 `/api/core/v1/me` 应返回 401，P1–P4 历史路由在基础配置下被拒绝。

初次文件交付的合成归档验证为 MOCK_ONLY；后续公司执行结果独立登记在 DELIVERY_REPORT。源码文件交付 ZIP 的 SHA256 与公司静态包/容器镜像摘要分别记录，不能混用。

# 本地开发

登录视觉复用 HeroPage，匿名时不传 directoryPath，通过 loginArtwork 传入 26 个仅展示的本地 Logo；匿名、booting 和 error 状态均保留 Logo。`pnpm --dir frontend test --maxWorkers=2 src/auth/LoginPage.test.jsx src/auth/AuthProvider.test.jsx src/AppNavigation.test.jsx` 验证登录、防重复跳转、服务失败重试与导航。实际浏览器需分别检查匿名 `/me` 401、依赖失败、身份检查中和已登录页面；本地合成身份入口仅验证路径/呈现，不能标作公司 UAC PASS。全屏检查应读取实际 innerWidth 与 clientWidth，避免将 Windows 缩放后的配置宽度误作 CSS 宽度。

完整命令见README及tools/README。Windows x64 / Node v24.19.0 / pnpm11.19.0；React19.1.0、Vite6.3.5、Motion14.1.0、GSAP3.15.0、OGL1.0.11沿用原型。新增路由7.18.5、TypeScript5.9.3及类型依赖精确锁定。

本地全站界面演示可以运行 `node tools/ui-lab/portal-preview.mjs <构建目录> <Core候选品牌JSON绝对路径> 29474`。候选文件取自固定 Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 的 `data/brand_master_candidates_v1.json`。查看操作回执需在构建时启用现有回执开关。服务仅绑定本地回环地址，品牌目录、审计、回执和身份均为本地演示数据。

品牌目录定向回归运行 `pnpm --dir frontend test --maxWorkers=2 src/workspace/WorkspaceAccess.test.tsx src/AppNavigation.test.jsx`。隔离联调固定 Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，在独立 SQLite 中使用 Core 自带初始化流程生成品牌，再用合成 OIDC 分别验证未配置品牌成员关系的超管与有单品牌关系的员工。建议检查目录游标遍历和 `q` 的返回值，以及超管应用已开通但工作台不出现可操作入口的场景。浏览器需要信任隔离 HTTPS 证书，证书阻断应单独记录。

前端构建输出 frontend/dist，Vite 将仓库的 THIRD_PARTY_NOTICES.md 同步到 dist 根目录，构建后核对声明文件和源码哈希一致。公司负责人仍需确认实际内部中台分发范围。构建过程不复制node_modules、证书、凭据、Core运行目录或合成数据。生产构建使用 index.html 作为唯一 HTML 入口。

PORTAL_TLS_CERT / PORTAL_TLS_KEY是开发证书文件路径；PORTAL_CORE_TARGET限loopback。缺证书时dev拒绝启动，不静默降级认证。真实生产变量/服务URL未配置。修改代理不修改Core Origin/CSRF语义。

Core 测试源由 `tools/start-core-fixture.ps1` 从固定提交导出到配置的产物目录，使用已有离线 Go 工具链。Core 仓库、Go 可执行文件、产物目录、编译缓存和模块缓存均可配置，见 [工具说明](../tools/README.md)。测试服务使用独立 SQLite、普通 SessionIdentity 与合成 OIDC。

运行 `node tools/check-core-integration.mjs '<fixture-manifest.json>' '<同一夹具运行目录下的新证据 JSON 路径>'` 验证网络链路。Node 显式信任本次夹具证书并保持 TLS 验证。浏览器证书信任仍按本地环境配置。

PR #7 历史收尾证据使用 Core `5b97e4b8833ab0283e5fc8e116851d48849206ac`。文件验证以此提交的 multipart 前置校验、版本冲突和下载授权语义为准。探针覆盖 A 开通列表、B1 单关系、B2 板块分页，以及无身份、权限拒绝、错误范围与重复 Cursor。数据、身份和 Cursor 台账均位于本次合成环境。

工具终端Ctrl+C停止自己启动的服务。保留本任务证据、源码和恢复目录；不自动清理其他进程/历史产物。升级用固定源码构建新静态包；回退旧静态包前检查Core契约兼容，无Portal数据库迁移。

原型基线只登记相对文件名和摘要。从任意目录调用脚本时，`--source` 或 `PORTAL_PROTOTYPE_SOURCE` 的相对路径均以当前目录为准，应指向原型的 `frontend` 目录。`--source` 优先。未配置、目录无效或校验失败均返回非零退出码。成功须比对全部 104 个源文件、检查迁移目标存在，并核对 12 个关键动效文件。原型文件与现用组件、测试的对应关系由 tools/check-prototype.py 校验。动效比对继续兼容 LF 和 CRLF 的差别。

```powershell
python -B -X utf8 tools/check-prototype.py --source '../brand-business-platform/frontend'
python -B -X utf8 -m unittest discover -s tools -p test_check_prototype.py -v
```

旧原型组件测试仍验证合成交互；新版AppNavigation测试替换旧账号密码和外部链接假设。看板测试显式开启合成契约，正式路由默认关闭，不代表已开发看板后端。

## 操作回执联调

前端菜单名称为「我的操作」，路由仍为 `/operations`，继续使用既有 Core 操作回执契约。界面文案调整不修改核验、确认或写入门禁。

使用 `tools/start-core-fixture.ps1 -ReceiptMode` 构建固定 Core 提交 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 与独立 SQLite、合成 OIDC 夹具。`tools/start-portal.ps1` 从该清单同步开启 Portal 的 `VITE_CORE_OPERATION_RECEIPTS` 与 `VITE_CORE_OPERATION_RECEIPT_UPLOADS`。正式启用前，所有 Core 副本、Portal 及其他消费者须切换到同一约定。切换时保留同源原标签页以继续核验 PR #7 遗留操作。存在 `applied` 记录时，通过「重新读取已保存结果」只读核验原对象。存在 `unverified` 记录时，保留标签页与门禁，通过业务列表或管理审计核对，无法确认时交负责人处理。旧版记录的保护范围是原标签页和员工。关闭原标签页、清理站点数据和从其他设备发起新操作均不能证明旧操作已核验。

同一 `check-core-integration.mjs` 依据夹具模式执行回执专项。运行验证包含独立 Cookie 容器、业务提交回执丢失、自撤超管重新登录及文件名百分号单次解码。Node 探针使用本次私有测试证书信任；Chromium 需认可本机开发证书，浏览器阻断独立登记。

## 工作站与服务路由联调

登录后分别以员工和超级管理员身份访问 `/workspace` 与 `/admin/cockpit`。从员工工作站选品牌，核对员工可见的授权范围及管理入口的权限判断。旧的品牌书签进入员工工作站。已下线的 P1 业务页面、P2 工作台 HTML 与旧静态资源应返回 404。

用已授权的测试请求逐项核对 Core 及 P1 至 P4 的既有 API。私有接口仍须验证会话、品牌与操作权限，接口可用性和设备接单另行验证。Portal 镜像构建时通过 `tools/bee-build-image.sh` 在隔离网络中核对页面与服务接口的实际返回。

### 碧柔任务入口本机联验

仅在回环隔离环境使用 `npm run build -- --mode local-biore`。当前配对 Core 默认仍返回 NOT_RELEASED；仅隔离HTTP夹具可在真实鉴权通过后，为固定合成品牌/应用适配入口响应，该适配必须在证据中明确记录，不代表默认构建或历史业务已开放。使用合成 OIDC、品牌授权、独立数据库和本机 P4 服务。默认 Portal 构建须确认不包含碧柔入口分包，默认 Core 与基础镜像均拒绝专项入口。

### A17 本机任务提醒联调

配对 Core 需要0022通知能力、0023请求语义迁移及带 execution_id 的通知回执引用。本轮只改任务参数传递和原操作恢复，不改确认版Demo布局或样式。准备页沿用创建弹窗的执行时间，避免后续修改时间与已选提醒冲突。

运行类型检查、taskNotifications/operations.notification、TaskLaunch.local、TaskNotificationFields、BioreReview 定向回归后，分别构建默认基础版和 local-biore；默认构建不能包含专项入口分包。浏览器联验使用隔离PostgreSQL、合成身份和假发送器，必须点击创建任务并查回通知及ACK回执。此证据不等于真实UAC、真实群通知或上海SIT验收。

通用任务名称通过配对Core0024独立名称表及员工元数据接口接线；业务敏感操作服务端审批仍未接入。选择敏感操作时禁止创建，并明确说明审批未接入，不能静默忽略或冒称已完成审批。不能据本次提醒接线宣称A17整版已完成。


任务名称增量须验证：空名称拒绝、中文输入随原草稿恢复、名称保存UNKNOWN后同操作号读回且不再次派发、名称与提醒两个回执各自确认、列表详情按名搜索保持原执行号。不得改变冻结信封、执行版本或原Functions门禁。敏感操作依旧拒绝创建，不能借名称接口放行。历史Core全量测试缺失的Git配置/交付对象不由本次改动伪造。

失败恢复回归还需覆盖名称/提醒明确NOT_APPLIED后的显式重新登记、重新核对返回UNKNOWN/PENDING时拒绝换键、新标识先落journal、原execution及dispatch次数不变。Core全局门禁已在NOT_APPLIED时释放，不能将其描述为全局写入锁死。
