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

`Jenkinsfile` 在公司节点编译前端；`Dockerfile` 只负责静态运行镜像，两者是先后关系。成功归档包含两个包：原有 `ops-portal.tar.gz` 保留 `dist/`，`ops-portal-container-context.tar.gz` 包含 Dockerfile、.dockerignore、deploy/nginx.conf 和 frontend/dist。两个包的 SHA256 一起写入 `ops-portal.sha256` 并自检、打印到日志；`build-info.txt` 记录源码 SHA、工具版本和容器配置摘要。BEE #7 已生成并归档这两个包，固定摘要见 DELIVERY_REPORT。公司 BEE 工作空间可能被清理，不能将工作空间浏览失败当作归档失败。

公司流水线直接使用同一次成功构建的输出；若由独立任务使用归档，须先校验 SHA256，在全新隔离目录解开容器上下文。下面命令仅供公司构建节点使用，不在本机执行：

```sh
# 仅公司 Jenkins 执行；NGINX_IMAGE 由受控 PORTAL_NGINX_IMAGE 提供已批准的固定 digest。
# SOURCE_COMMIT 从同次归档 build-info.txt 的 source_commit 取得。
docker build --build-arg NGINX_IMAGE="$NGINX_IMAGE" \
  --build-arg PORTAL_SOURCE_SHA="$SOURCE_COMMIT" \
  --tag "ops-portal:$SOURCE_COMMIT" .
```

公司 Harbor 公共元数据已核对 `ic/nginx:1.29.1`：Linux/amd64，digest `sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9`。本版本由公司 runner 通过 `PORTAL_NGINX_IMAGE` 注入已批准的固定 digest；脚本只拉取显式绑定的 digest，不追随 latest/alpine 浮动 tag、不安装运行包、不读取或复制节点凭据。Dockerfile 使用 nginx、mime.types、sh、chmod、mkdir、chown、rm 和 curl，默认 UID/GID 700:700；配置和静态资源对该 UID 可读。构建阶段检查首页、第三方声明及 `nginx -t`，随后删除可能生成的 PID 文件。运行阶段监听 8080，PID 和全部临时目录位于 UID 700 所有、0700 的 `/tmp/portal-nginx`，日志写 stdout/stderr。`.dockerignore` 只允许静态输出及必需配置进入上下文，不复制整个源码仓库。

授权分支 `build/portal-bee-static-build` 的 Jenkins 最后执行 `bash tools/bee-build-image.sh`，无宿主端口。代理回归使用独立的 Docker 内部网络与模拟 Core。先按 SIT 实际 UID 700 / GID 0、无 `/tmp` 挂载验证镜像原始目录，核对全部静态文件 SHA256、Docker 健康、HTTP 边界和 SIGQUIT 优雅退出；再独立验证只读根模式，仅将 `/tmp/portal-nginx` 挂成 UID/GID 700:700、0700 的临时目录。不能用挂载整个 `/tmp` 的通过结果代替镜像原目录权限验证。通过后推送由 `PORTAL_IMAGE_REPOSITORY` 配置的批准仓库，以源码 SHA 前 7 位为 tag，与 Core / BEE 标准版本格式一致；完整 SHA 仍记录在 OCI revision 和构建归档中，不使用 latest。push 成功后仅归档返回的 digest，不再 pull 或执行上传后的镜像检测。`image-*` 证据与包一起归档，失败不写 PASS；只清理本 Job 创建的测试容器，不删除共享镜像。镜像漏洞扫描、公司入口路由、SSO/SIT、生产部署须分别验收。#11 历史原名及源码身份保留。

SIT 发布 1032957 曾因 `/tmp/nginx.pid` 权限失败，另有平台附加钩子失败。修复运行目录后 #3 验证通过，但 SIT 1033028 仍因 FailedPostStartHook 终止。#4 真实镜像复现 UID 700 无 passwd 用户、vmuser 不存在。镜像真实用户/限定 sudo 与命名入口适配已在公司 #6 / 1343628（源码 318c0a8）通过完整原始钩子测试；SIT 1033226 成功，两个副本持续就绪超过 5 分钟、重启数 0。实际 postStart 未改且启动成功；preStop 在公司容器验证通过，本次未为验收主动终止健康 SIT 副本。BEE“标准镜像”保持 true；错误申请工单 2997475 已撤回，无需另提生命周期配置变更工单。SIT 重发按用户明确授权通过 Bee CLI 单独执行，不加入 Jenkins 自动部署。

`/customize_health` 仅返回静态容器存活状态；React Router 页面刷新回退 index.html，`/assets/` 缺失文件返回 404。公司入口处理 HTTPS。BEE 注入 `ENV_ORIGIN=sit` 时，Portal 从 `/etc/resolv.conf` 读取集群 DNS，转发 `/api/core/` 到部署环境注入的 `CORE_SIT_SERVICE`，转发 Host 使用 `PORTAL_SIT_SERVER_NAME`。两者均须经部署方核验并提供，缺失时拒绝启动；示例只用隔离重放所需的虚构服务。匿名 `/api/core/v1/me` 应返回 401 UNAUTHENTICATED。不要把开发用 Vite 代理地址当作容器后端地址。当前 Jenkinsfile 已包含 docker build/push，实际执行结果见 DELIVERY_REPORT；不执行部署。

初次文件交付的合成归档验证为 MOCK_ONLY；后续公司执行结果独立登记在 DELIVERY_REPORT。源码文件交付 ZIP 的 SHA256 与公司静态包/容器镜像摘要分别记录，不能混用。

# 本地开发

V2 三容器合成验收使用独立 HTTPS Portal 与单一 Core 员工会话。监听器、TLS 挂载和 P2 浏览器步骤见 [V2 本地容器](V2_LOCAL_CONTAINER.md#三容器-https-验收--three-container-https-acceptance)。
The V2 three-container fixture uses a dedicated HTTPS Portal and one Core employee session. See the [V2 local container guide](V2_LOCAL_CONTAINER.md#三容器-https-验收--three-container-https-acceptance) for listeners, the TLS mount, and browser steps for P2.

星系主题使用 Canvas 和 CSS。欢迎页与登录页自动旋转，支持拖动、方向键与减少动态效果，不再显示暂停、重播及右下角提示。工具集复用双轨品牌轮播。子页面 WorkspaceStars 调用欢迎页同一个 galaxy.js，以象牙白配色、300 秒周期缓慢旋转，最多 20 fps 绘制；后台及欢迎页暂停，减少动态效果时静止。定向验证可运行 `pnpm --dir frontend test src/layout/WorkspaceStars.test.jsx`；浏览器还需核对实际旋转、减少动态效果及两页均无星场工具栏。Apple 设备优先使用系统字体，Windows 回退到本机无衬线字体。

登录视觉复用 HeroPage，匿名时不传 directoryPath，通过 loginArtwork 传入 26 个仅展示的本地 Logo；匿名、booting 和 error 状态均保留 Logo。`pnpm --dir frontend test --maxWorkers=2 src/auth/LoginPage.test.jsx src/auth/AuthProvider.test.jsx src/AppNavigation.test.jsx` 验证登录、防重复跳转、服务失败重试与导航。实际浏览器需分别检查匿名 `/me` 401、依赖失败、身份检查中和已登录页面；本地合成身份入口仅验证路径/呈现，不能标作公司 UAC PASS。全屏检查应读取实际 innerWidth 与 clientWidth，避免将 Windows 缩放后的配置宽度误作 CSS 宽度。

完整命令见README及tools/README。Windows x64 / Node v24.19.0 / pnpm11.19.0；React19.1.0、Vite6.3.5、Motion14.1.0、GSAP3.15.0、OGL1.0.11沿用原型。新增路由7.18.5、TypeScript5.9.3及类型依赖精确锁定。

本地全站界面演示可以运行 `node tools/ui-lab/portal-preview.mjs <构建目录> <Core候选品牌JSON绝对路径> 29474`。候选文件取自固定 Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 的 `data/brand_master_candidates_v1.json`。查看操作回执需在构建时启用现有回执开关。服务仅绑定本地回环地址，品牌目录、审计、回执和身份均为本地演示数据。

品牌目录定向回归运行 `pnpm --dir frontend test --maxWorkers=2 src/workspace/BrandWorkspace.test.tsx src/AppNavigation.test.jsx`。隔离联调固定 Core `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，在独立 SQLite 中使用 Core 自带初始化流程生成品牌，再用合成 OIDC 分别验证未配置品牌成员关系的超管与有单品牌关系的员工。建议检查目录游标遍历和 `q` 的返回值，以及超管应用已开通但工作台不出现可操作入口的场景。浏览器需要信任隔离 HTTPS 证书，证书阻断应单独记录。

前端构建输出 frontend/dist，Vite 将仓库的 THIRD_PARTY_NOTICES.md 同步到 dist 根目录，构建后核对声明文件和源码哈希一致。公司负责人仍需确认实际内部中台分发范围。构建过程不复制node_modules、证书、凭据、Core运行目录或合成数据。UI 实验入口位于 tools，默认生产构建仅使用 index.html 作为 HTML 入口。

PORTAL_TLS_CERT / PORTAL_TLS_KEY是开发证书文件路径；PORTAL_CORE_TARGET限loopback。缺证书时dev拒绝启动，不静默降级认证。真实生产变量/服务URL未配置。修改代理不修改Core Origin/CSRF语义。

Core 测试源由 `tools/start-core-fixture.ps1` 从固定提交导出到配置的产物目录，使用已有离线 Go 工具链。Core 仓库、Go 可执行文件、产物目录、编译缓存和模块缓存均可配置，见 [工具说明](../tools/README.md)。测试服务使用独立 SQLite、普通 SessionIdentity 与合成 OIDC。

运行 `node tools/check-core-integration.mjs '<fixture-manifest.json>' '<同一夹具运行目录下的新证据 JSON 路径>'` 验证网络链路。Node 显式信任本次夹具证书并保持 TLS 验证。浏览器证书信任仍按本地环境配置。

PR #7 历史收尾证据使用 Core `5b97e4b8833ab0283e5fc8e116851d48849206ac`。文件验证以此提交的 multipart 前置校验、版本冲突和下载授权语义为准。探针覆盖 A 开通列表、B1 单关系、B2 板块分页，以及无身份、权限拒绝、错误范围与重复 Cursor。数据、身份和 Cursor 台账均位于本次合成环境。

工具终端Ctrl+C停止自己启动的服务。保留本任务证据、源码和恢复目录；不自动清理其他进程/历史产物。升级用固定源码构建新静态包；回退旧静态包前检查Core契约兼容，无Portal数据库迁移。

原型基线只登记相对文件名和摘要。从任意目录调用脚本时，`--source` 或 `PORTAL_PROTOTYPE_SOURCE` 的相对路径均以当前目录为准，应指向原型的 `frontend` 目录。`--source` 优先。未配置、目录无效或校验失败均返回非零退出码。成功须比对全部 104 个源文件、检查迁移目标存在，并核对 12 个关键动效文件。显式重命名仅包含 src/App.jsx → src/App.tsx 与 vite.config.js → vite.config.ts。动效比对继续兼容 LF 和 CRLF 的差别。

```powershell
python -B -X utf8 tools/check-prototype.py --source '../brand-business-platform/frontend'
python -B -X utf8 -m unittest discover -s tools -p test_check_prototype.py -v
```

旧原型组件测试仍验证合成交互；新版AppNavigation测试替换旧账号密码和外部链接假设。看板测试显式开启合成契约，正式路由默认关闭，不代表已开发看板后端。

## 操作回执联调

前端菜单名称为「我的操作」，路由仍为 `/operations`，继续使用既有 Core 操作回执契约。界面文案调整不修改核验、确认或写入门禁。

使用 `tools/start-core-fixture.ps1 -ReceiptMode` 构建固定 Core 提交 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 与独立 SQLite、合成 OIDC 夹具。`tools/start-portal.ps1` 从该清单同步开启 Portal 的 `VITE_CORE_OPERATION_RECEIPTS` 与 `VITE_CORE_OPERATION_RECEIPT_UPLOADS`。正式启用前，所有 Core 副本、Portal 及其他消费者须切换到同一约定。切换时保留同源原标签页以继续核验 PR #7 遗留操作。存在 `applied` 记录时，通过「重新读取已保存结果」只读核验原对象。存在 `unverified` 记录时，保留标签页与门禁，通过业务列表或管理审计核对，无法确认时交负责人处理。旧版记录的保护范围是原标签页和员工。关闭原标签页、清理站点数据和从其他设备发起新操作均不能证明旧操作已核验。

同一 `check-core-integration.mjs` 依据夹具模式执行回执专项。运行验证包含独立 Cookie 容器、业务提交回执丢失、自撤超管重新登录及文件名百分号单次解码。Node 探针使用本次私有测试证书信任；Chromium 需认可本机开发证书，浏览器阻断独立登记。

## 碧柔复查联调

本地沿用 HTTPS 开发入口和 Core 回环配置。设置 `PORTAL_P4_TARGET` 为隔离 P4 服务的回环 HTTP(S) 地址后启动 Vite，浏览器始终从同源 /api/p4/ 请求。未设置时该路径返回 503。品牌工具集通过现有 /api/core/ 代理读取 Core 目录和安装包。隔离联调可关闭 P4，分别核对品牌工具集的目录及同源下载。组件测试命令为 `pnpm --dir frontend test --maxWorkers=2`。

上海 SIT 镜像沿用 `ENV_ORIGIN=sit`。在必填的 `CORE_SIT_SERVICE` 和 `PORTAL_SIT_SERVER_NAME` 之外，部署方可将 `P4_SIT_SERVICE` 设置为已核验的共享业务 Service 完整 DNS 与端口，格式为 `<service>.sit.svc.cluster.local:<port>`。未配置时 P4 返回 503，Core 转发仍生效。启用后按原路径、查询、会话及 CSRF 头转发，Nginx 不自动重放写入。仅 Core 工作区服务路径在代理层允许 13 MiB 请求，以容纳 Core 的 12 MiB 工作区、128 KiB 摘要和封装字段。构建脚本在隔离网络以合成上游检查两条路由；本轮本地 Nginx 代理演练与公司镜像验收分别记录。

### 上海 SIT 单笔验收

1. 固定三方版本，核对 P4 回查和归档字段，开通碧柔应用及普通员工权限。准备脱敏原表、已知规则与差异、预期文件摘要，以及已授权的员工设备和对应品牌的两个实际安装包。超管记录 P4 统计时点及今日新建基线，在可排除其他新增的试点范围执行。
2. 普通员工选择工作簿后记录任务 ID、Core 原表 file_id 和原表 SHA-256，确认此时尚未派发。刷新或通过工具集配对后，在同一任务恢复原表和预览。员工确认范围与规则并点击开始后，核对派发只产生一个执行记录，记录规则摘要和员工机版本。
3. 工具处理后，由共享容器归档。回到任务链接检查执行状态、业务结论、归档状态及两个不同的 file_id。分别下载并核对原表、结果包的 SHA-256。用缺少授权的测试身份验证拒绝。
4. 超管刷新使用统计，比较同一上海自然日、同一来源和覆盖范围的新快照，核对 P4 今日新建增量为 1。下载、补传和回查均不应再增加逻辑任务数。保留脱敏回执和快照时点。

## 首批试点联调

本地 `PORTAL_P4_TARGET` 和上海 SIT `P4_SIT_SERVICE` 同时服务 `/api/p4/` 和 `/p1/`。本地目标使用回环地址，SIT 使用已核验的共享业务 Service。用对应授权核对 ANF、HCO 和 BAPE 的品牌工具集，检查下载路径中的品牌和应用、版本及摘要。工具下载走 Core 同源代理。BAPE 旧版 V24 目录可以在 Portal 滚动切换期间继续使用。

## 跨电脑复查接入

上海 SIT 与已开启短期授权的 ANF 和 BAPE 配套验收。使用当前员工同源登录会话，从待领取任务打开本机工具。若系统未从该链接打开程序，从当前品牌工具集安装。授权确认只覆盖该任务。不同电脑用原工号读回原任务，旧电脑已领取或正在运行时显示其进度。待领取任务的回查和原始提交仍走 P4。切换到 HCO 或旧 Core 时，核对任务和工具集仍可用。

隔离验收使用合成员工和任务跑 `pnpm --dir frontend test --maxWorkers=2 PilotHandoffPage PilotReview AppNavigation`，覆盖跨电脑打开任务、授权前主动确认、CSRF、登录回跳及拒绝跨范围。真实 Windows 程序唤起、Core 发证及员工试点需在配套环境核验。
