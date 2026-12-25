---
document_id: OPS-PORTAL-FRONTEND-V1-DELIVERY-REPORT
title: "Portal V1 交付与审核整改"
version: V1.1
status: REVIEW
created_at: 2026-11-12
updated_at: 2026-11-19
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019"
---

# Portal V1 交付与审核整改

## 2026-11-20 · PORTAL_CORE_PROXY_FIX_V1

Portal 源码 `3d91aa383ef6d994d8237fd6fde6276cceeb96b1`，分支 `build/portal-bee-static-build`。公司 BEE 构建 #8（1344495）通过类型检查、26 个测试文件的 204 项测试和镜像内 HTTP 验证，包含转发编码查询并收到模拟 Core 的 401。构建上下文包 SHA256 为 `43f1dc4fb4ab97d6f63078400a89f4479d65e4d3cb5d16bd5dcca2a1c7bba214`，上海 ACR 镜像 `:3d91aa3` 的推送摘要为 `sha256:19b2dc80471864b415bd74f0b1029706f070be1f8125c1f5d31546256a590c30`。

上海 SIT 发布 1033855 于 18:44:58 成功。通过 Portal 域名访问匿名 `/api/core/v1/me`，实际结果由 503 API_ROUTING_NOT_CONFIGURED 变为 401 UNAUTHENTICATED。浏览器点击「公司统一登录」进入 `https://account-sit.baozun.com/idp/`，标题为「宝尊统一身份认证 · UAC」。账号认证、回调和业务会话待用户实测。LOCAL_BUILD=NOT_RUN；RELEASE_CANDIDATE=COMPANY_BUILT；SIT_DEPLOYED=PASS；PRODUCTION_DEPLOYED=NOT_RUN。

## 2026-11-20 · PORTAL_LOGIN_BRAND_FIX_V1

仓库 `ops-portal`，分支 `build/portal-bee-static-build`。本轮沿用公司构建及 SIT 发布授权，未合并 main、未发布生产。

| 项目 | 实际结果 |
| --- | --- |
| 实测源码 | `1a8d5012a738294bc60c4df25677758e1facecb1`，GitHub / 公司 GitLab 回读一致 |
| 修改文件 | HeroPage.jsx、LoginPage.jsx、space.css、loginArtwork.js；LoginPage.test.jsx、AppNavigation.test.jsx |
| 行为 | 匿名/booting/error 显示 26 个本地 Logo；欢迎页与登录页共同删除右下角暂停、重播及提示；授权目录仍由 Core 提供 |
| 文档 | README、ARCHITECTURE、API_CONTRACT、DEVELOPMENT、CHANGELOG、目标卡和本报告更新；DATABASE=DOCS_NO_CHANGE，无数据结构变化 |
| 本地验证 | 回归先失败后修复；26 文件 / 204 项 PASS，TypeScript PASS；HTTPS 开发预览及 390 CSS 像素窄屏、减少动态效果检查完成；预览已停止 |
| 公司构建 | BEE #7 / 1344357，slave-node212，building=false / SUCCESS；TypeScript、204 项测试、Vite、22 静态文件和上传前容器检查通过 |
| 静态包 SHA256 | `4e3a9d7a53ef69c7e936d3b76afbf3a10521b9caecd1b256203d2687ed3c66ca` |
| 容器上下文包 SHA256 | `cf677b83efa148ebac9346fab2844af93d36dd71561f21979a6f1d41724b15bf` |
| 镜像 | `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal:1a8d501` |
| push digest | `sha256:f3c1deed91b65802c7c77db69d127c1717532b28cc653ba4396e6a4087a370ee`；未进行上传后镜像仓库检测 |
| SIT 发布 | 1033788，2026-11-20 17:42:29–17:43:00，status=0 / 发布成功 |
| 容器 | `rsc-1zu-ops-portal-5c778c944d-vm79k`、`rsc-1zu-ops-portal-5c778c944d-72rd5` 均 Running / Ready / 0 重启，镜像 tag 为 1a8d501 |
| 实际域名 | `https://rscsiyu-sit.baozun.com/`，JS 为 index-D7uTTkfi.js；26 个 Logo 资源 HTTP 200，无工具栏，自动旋转正常 |
| 边界及下一步 | 页面仍报 HTTP_503；下一步独立排查 UAC/Core 登录服务。实际登录后欢迎页尚不能验收，删除共享工具栏由源码和回归覆盖 |

证据：`D:/AI_DEV/artifacts/ops-portal/login-brand-fix-20261120/` 中的 bee-build-7.json、bee-status.json、bee-release.json、sit-browser.json、sit-steady.json、sit-final.png。最终文档提交不替代实测源码。LOCAL_BUILD=NOT_RUN；RELEASE_CANDIDATE=BUILT_AND_PUSHED；SIT_DEPLOYED=PASS；PRODUCTION_DEPLOYED=NOT_RUN；LIVE=PARTIAL（界面已验、业务登录未通）。测试环境 jsdom 仍输出已有 Canvas 未实现提示，浏览器 Canvas 实测正常，不将该提示混作业务失败。

## 2026-11-19 · 生命周期修复及 SIT 发布成功（当前结果）

任务 `PORTAL_BEE_BUILD_V1`，仓库 `ops-portal`，分支 `build/portal-bee-static-build`。沿用用户明确授权的公司构建、上海镜像推送与 SIT 重发；生产未部署。旧镜像已在公司 #4 复现 sudo 的 UID 700 用户缺失错误；#5 核对公司标准镜像身份后实施有限适配，不修改共享平台模板或 Core。

| 项目 | 实际结果 |
| --- | --- |
| 实测源码 | `318c0a8ca01730aaa24219ddb5cea8860044cf32`，触发前 GitHub / 公司 GitLab 回读一致 |
| 修复文件 | Dockerfile、.dockerignore、Jenkinsfile、tools/bee-build-image.sh；新增 deploy/ops-portal、deploy/portal-sit-sudoers |
| 修复内容 | vmuser=700:700；sudo 限 Portal/SIT 四条日志命令；命名 PID 1 将 TERM 转发为 Nginx QUIT 并等待退出 |
| 公司构建 | BEE #6 / 1343628，slave-node216，building=false / SUCCESS |
| 验证 | TypeScript、26 文件 / 201 项测试、Vite、22 静态文件及原无挂载/只读运行检查 PASS；原始 postStart/preStop、权限拒绝及启动错误传播 PASS |
| 静态包 SHA256 | `cab0f3feccb8dcec4a568de389b6d8743063bf225759b6217997b9c1be607590` |
| 容器上下文包 SHA256 | `153ff9f9f9eb3169c95784fc8cfc0730979206018a5b1acc8dbb2ed2d4efe34b` |
| 镜像 | `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal:318c0a8` |
| push digest | `sha256:a94f7359d425ca7b8a9ce83228adc877a30bc431d4bf18c199acdb941ca0552e` |
| SIT 发布 | CLI 1033226，2026-11-19 19:49:17–19:49:37，status=0 / 发布成功 |
| 实际运行 | 两个新 Pod 68c94d449b-xzrrp / 68c94d449b-s2vs5 均 Running、Ready；最终复核持续就绪 5 分 19 秒、重启数均 0 |
| 运行绑定 | 两 Pod imageID 与 push digest 一致；UID 700、平台原 postStart/preStop 和健康探针保留；两 Pod 事件均 Normal，无钩子失败或 BackOff |

公司测试使用无真实 hostPath 的合成 root-owned tmpfs。平台原始 postStart 已随本次实际 SIT 启动成功；精确 preStop 在公司容器中通过，本次未额外终止健康 SIT 副本。没有关闭安全设置、没有将日志初始化改成忽略失败、没有复制 base-norm 的无限制 sudo。流水线在 push 后结束；上述运行读回是已授权的实际 SIT 发布验收，不是独立 registry 上传后检测。

README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、目标卡与本报告已同步。API_CONTRACT / DATABASE=DOCS_NO_CHANGE，无业务接口或数据结构变化。本地仅 bash 语法与 diff 检查；未执行本地生产构建，本地预览运行未复核。最终文档提交另行记录，不冒充镜像源码。完整证据位于 `D:/AI_DEV/artifacts/ops-portal/sit-hook-fix-20261119/`，包括 bee-1343628.txt、build-6-status.json、release-1033226.json、runtime-sanitized.json、pods-final.json 和两个 Pod 的事件。原始 Pod YAML 含平台敏感注入字段，只保留所需白名单，不归档或上传完整 YAML。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；`COMPANY_BUILD/SHANGHAI_ACR_PUSH=PASS`；`RELEASE_CANDIDATE=BUILT_SIT_RUNTIME_VERIFIED`；`SIT_DEPLOYED=PASS`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。本次 A8/A9 故障验收通过，业务域名、公司 UAC/Core 联调仍须独立验收。下一步检查 SIT 入口及业务登录链路。保留历史证据与当前已验入口，不删除现场、不合并 main。下文旧失败结论与配置工单建议已由本节取代，无需另提生命周期配置工单。

## 2026-11-19 · UID 700 修复已构建，SIT 生命周期仍阻塞

任务 `PORTAL_BEE_BUILD_V1`；仓库 `ops-portal`，分支 `build/portal-bee-static-build`。用户授权按五步修复后重新发布 SIT，目标为 `aliyun-sh-k8s-test-cluster` / `sit`。中央 DEVELOPMENT 基线不扩大为生产发布授权。未改前端、Core、API、数据库或公司公共模板。

| 项目 | 实际结果 |
| --- | --- |
| 修复 | UID/GID 700:700，独占 `/tmp/portal-nginx`，构建校验后无 PID 残留；stdout/stderr 与 SIGQUIT 保留 |
| 实测源码 | `76c2bfa0b9041637f1a03a834768a8fce2d5ee80`；触发前 GitHub / 公司 GitLab 远端一致 |
| 公司构建 | BEE #3 / 1343430，CLI；slave-node212；2026-11-19 17:46:02 开始，74.264 秒，`building=false` / `build_result=SUCCESS` |
| 测试 | TypeScript、26 文件 / 201 项、Vite、22 静态文件 hash、八条 HTTP 路径和 Docker health PASS；按 UID 700 / GID 0 无 `/tmp` 挂载验证，再单独验证只读根模式，两者均正常停止 |
| 静态包 SHA256 | `cdc56502ad146a236610769f5a70a94e625b47ea2d9e6aa53b53899a160177a1` |
| 容器上下文包 SHA256 | `7fe25b760a41090eeae4f804e779967dfbce17457c11e70ce9686b7548e9be42` |
| 镜像 | `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal:76c2bfa` |
| push digest | `sha256:01688bd4b0147ff753e684dc0ed1cf74661aa02d7cc3d437f51180a49c0f5796` |
| 镜像 ID | `sha256:dfafc687fcdeb7176f4664145a912fef0a99a3776f8fa633ddd2859e4eb7a8aa` |
| SIT 重发 | CLI 创建/执行 1033028，维护任务 1033091；17:56:37–17:57:08，终态 `status=1`，CrashLoopBackOff |
| 新 Pod | `rsc-1zu-ops-portal-5f5c5c5cb9-rxpk2`、`rsc-1zu-ops-portal-5f5c5c5cb9-9pvmv`，均未 Ready |

新镜像实际拉取成功，运行 Pod 的 imageID 与 push digest 一致。首个新 Pod 仍使用 runAsUser=700 / 实际 GID 0；读取的首个 Pod 前次日志及第二个 Pod 当前日志均为空，无原先 PID 权限错误。事件为 Started → FailedPostStartHook → Killing，另有 FailedPreStopHook；lastState 为 exitCode=0 / Completed，约 11 秒后退出。当前故障定位为平台在启动钩子失败后终止容器，不再用旧 PID 权限错误解释本次失败。CLI 未返回钩子内部 stderr，不伪称已经证明缺少 sudo 或 vmuser。

平台生成的 Pod lifecycle 仍包含 sudo/vmuser 日志初始化，以及 `sleep 10;pkill -15 ops-portal`。这些不在 Portal Dockerfile/Jenkinsfile 中；具体来自平台默认模板还是已有应用配置，尚需运维确认。BEE 页面“标准镜像”说明为“多个环境使用同一个容器镜像”，并非钩子开关。错误申请 2997475 已读回“用户撤回”，standard_image 保持 true。未关闭安全配置、未修改共享模板或伪造命令兼容层。

下一动作：运维在 Portal/SIT 的持续发布配置中移除日志初始化 postStart，将 preStop 改为 `nginx -s quit -c /etc/nginx/nginx.conf`，或提供公司要求的受支持适配方式；配置确认后使用同一镜像重发，验收两个新 Pod Ready、健康探针通过及重启数稳定。当前 PM 的 CLI 与页面均没有生命周期编辑入口。具体工单内容已准备在 `D:/AI_DEV/artifacts/ops-portal/sit-uid700-20261119/sit-lifecycle-request.txt`，尚未提交，等待用户对此运维工单的授权。

源文件变更为 Dockerfile、deploy/nginx.conf、tools/bee-build-image.sh；README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、目标卡和本报告同步。API_CONTRACT / DATABASE=DOCS_NO_CHANGE，无接口或数据变化。本地 bash 语法、完整 diff、敏感信息检查 PASS；未本地生产构建，本地预览运行未复核。前端树仍为 `ac10715713915276a99ca3f5c98aa3a11eaf169b`。最终文档提交单独记录，不冒充实测镜像源码；不合并 main。

证据目录 `D:/AI_DEV/artifacts/ops-portal/sit-uid700-20261119/`，包括公司终态、日志、发布创建/执行/终态、Pod 事件与脱敏运行配置。`bee-1343430.txt` SHA256=`69cae2963851b6fcc409838b7a3a1b7c9f466f9e8aeffe21cfd20a43416b703a`。实际部署读回属于用户授权的 SIT 验收；没有独立上传后 registry 拉取或镜像检测。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；`COMPANY_BUILD/SHANGHAI_ACR_PUSH=PASS`；`RELEASE_CANDIDATE=BUILT_SIT_RUNTIME_FAILED`；`SIT_DEPLOYED=FAILED`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。A1–A7 PASS，A8/A9 FAIL；五步尚未全部完成。下文为历史记录。

## 2026-11-19 · CLI 构建与上海 ACR 推送

任务 `PORTAL_BEE_BUILD_V1`。用户授权 Portal 与 Core 使用同一上海 VPC registry，并通过 CLI 构建推送。仓库 `ops-portal`，分支 `build/portal-bee-static-build`；中央基线 `ebd1452a501fa632d04ed8e23a1282d61eecde65` 为 DEVELOPMENT。本轮只改镜像仓库、版本格式及文档，复用 Dockerfile / Nginx 和前端；前端树 `ac10715713915276a99ca3f5c98aa3a11eaf169b` 与已定版 main 一致。

| 项目 | 实际结果 |
| --- | --- |
| CLI | `bee build run --project rsc-1zu --app ops-portal --branch build/portal-bee-static-build`，无构建参数；状态返回 `client_source=cli` |
| BEE | #2 / ID 1343365；2026-11-19 17:12:46 开始（公司页面时间）；slave-node211；80.639 秒；`building=false`、`build_result=SUCCESS` |
| 实测源码 | `bd7ad8ab61a0f8924a009536ac1a8062c2bc3661`，与触发前 GitHub / 公司 GitLab 回读一致 |
| 工具链 / 测试 | Node v24.21.0、pnpm 11.19.0；TypeScript、26 文件 / 201 项、Vite PASS |
| 静态包 SHA256 | `73c39e4f88ae96b50963e2c8f22e5a25d7866ca9148db12743258a3651574e3e` |
| 容器上下文包 SHA256 | `f1f2e39f1a766327747d761fb2c33c719d7f4627196af80f768b95f11c343dbe` |
| 上传前验证 | 22 个静态文件逐项 SHA256、非 root / 只读运行、nginx -t、Docker health、八条 HTTP 边界及缓存检查 PASS |
| 最终镜像 | `alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal:bd7ad8a` |
| push 返回 digest | `sha256:7d71349eab4fd2bd1a4e33f93e1dd2e14fa1450e18df7915e6a9f302db7c4b90` |
| 构建镜像 ID | `sha256:c87ec29f0dbfef079f4981117d7ca1520a30ab0ec10673db718e5c7fda823878` |
| 上传后检测 / 部署 | `NOT_RUN_BY_USER_REQUEST` / `NOT_RUN` |

基础镜像仍是公司 `ic-harbor.baozun.com/ic/nginx@sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9`。只使用 Jenkins 节点既有认证，不读取或导出凭据。镜像包含 Nginx 与本次静态资源；完整源码 SHA 保留在 OCI revision 和归档，不以短 tag 替代来源记录。

终态与完整日志通过 `bee build status` / `bee build logs --build-id 1343365` 取得，无上传后 registry 查询、pull 或运行检测。证据目录 `D:/AI_DEV/artifacts/ops-portal/acr-20261119/`；`bee-1343365.txt` SHA256 为 `03e0444cbfe0849ac7360cb2a6df975202ec15e2c0e38c1072144aabd44c5665`。Jenkins 归档目录为 `dist/bee/2-bd7ad8ab61a0f8924a009536ac1a8062c2bc3661/`。构建保留既有 jsdom Canvas、Framer Motion use-client 及 Vite chunk 警告，实际测试和构建通过。

修改 Jenkinsfile、tools/bee-build-image.sh；README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、本报告与构建目标卡同步。API_CONTRACT / DATABASE 为 DOCS_NO_CHANGE，无接口或数据变化。本地执行 bash 语法、完整 diff、敏感信息检查，不在本机生产构建；公司执行 A1–A6 均 PASS。最终文档提交和双远端 SHA 另绑定至同目录 `delivery.json`，不冒充实测镜像源码。不合并 PR #15，不改已定版 main，不改 Core。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；本地运行 `NOT_VERIFIED`；`COMPANY_BUILD=PASS`；`SHANGHAI_ACR_PUSH=PASS`；`RELEASE_CANDIDATE=BUILT_NOT_RELEASE_APPROVED`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。本次构建和推送无剩余阻塞；真实 Core/UAC/SIT 未执行。NEXT_ACTION：SIT 发布使用上海镜像版本 `bd7ad8a`，发布执行与运行验收另行处理。以下保留历史结果。

## 2026-11-19 · 新分支 BEE #1 重新构建与 Harbor 推送

任务 `PORTAL_BEE_BUILD_V1`。用户要求“重新上传构建”，实际执行一次新分支完整公司构建。仓库 `ops-portal`，分支 `build/portal-bee-static-build`；复用原 Jenkinsfile / Dockerfile / 镜像脚本，未修改实现。中央文档 `ebd1452a501fa632d04ed8e23a1282d61eecde65` 仍为 DEVELOPMENT；本次授权为公司构建和镜像推送，未扩大到发布部署。

| 项目 | 实际结果 |
| --- | --- |
| BEE | 新分支 #1 / ID 1342700；2026-11-19 10:12:44（页面开始时间）；slave-node213；SUCCESS |
| 实测源码 | `fc065f4390264f0ea1de9562f69833534b0b3107`，与触发前公司远端一致 |
| 工具链 | 公司 Node v24.21.0 / pnpm 11.19.0 |
| TypeScript / 前端测试 / Vite | PASS / 26 文件、201 项 PASS / PASS |
| 静态包 SHA256 | `bc0bef47d8687f0ed7bf9acbc3745b4fa6d910dae5b76ea31fbd9a8c935d5252` |
| 容器上下文包 SHA256 | `e87cd5816e36ed5874e5b05ce244965d6cd7e450d5fdc2f7a01f5d18c11927c2` |
| 公司基础镜像 | `ic-harbor.baozun.com/ic/nginx@sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9`，nginx 1.29.1 |
| 上传前验证 | 22 个静态文件逐项 SHA256、非 root / 只读容器、nginx -t、Docker health、缓存及八条 HTTP 边界检查 PASS |
| 最终镜像 | `ic-harbor.baozun.com/rsc-1zu/rsc-1zu_ops-portal:fc065f4390264f0ea1de9562f69833534b0b3107-bee1` |
| 构建镜像 ID | `sha256:51bf90350ec8472b689ceaf68dfc817368eac6e8cb2335f8331025153d9ed591` |
| push 返回 digest | `sha256:f6d4a743b7639ff877ad6c5ccd303af1a83b6b0dfeaf0a140eef126537468faf` |
| 上传后检测 | NOT_RUN_BY_USER_REQUEST；无新镜像拉取、运行或仓库扫描 |

本次原始日志为 `D:/AI_DEV/artifacts/ops-portal/rebuild-20261119/bee-1342700.txt`，末尾为 `Finished: SUCCESS`；Jenkins 归档位于 `dist/bee/1-fc065f4390264f0ea1de9562f69833534b0b3107/`。既有 jsdom Canvas 提示和 Vite chunk 大小警告仍在，201 项测试实际通过。A1–A6 按本卡最终授权范围全部完成，不把公司静态容器测试称为真实 Core / UAC / SIT。

构建前实读 BEE 新分支扫描成功、nextBuildNumber=1；原 #11 的 Harbor 镜像仍存在，未删除或覆盖。旧分支构建日志接口返回 Requested item could not be found，历史未恢复；新 #1 是新分支独立构建记录。没有再次更名、调整保留策略或修改 BEE 工单；不根据新分支可构建反推工单审批状态。

仅更新 README、PORTAL_BEE_BUILD_V1、CHANGELOG、本报告。ARCHITECTURE / API_CONTRACT / DATABASE / DEVELOPMENT 为 DOCS_NO_CHANGE：本轮没有架构、接口、数据、开发流程变化。最终文档 commit、双远端回读及原始日志 SHA256 绑定至同目录 `delivery.json`；文档提交不冒充实测源码。未重跑文档无关的本地测试，执行 diff / 内容与敏感信息检查。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；本地运行 `NOT_VERIFIED`；`COMPANY_BUILD=PASS`；`HARBOR_PUSH=PASS`；`RELEASE_CANDIDATE=BUILT_NOT_RELEASE_APPROVED`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。本次镜像上传无剩余阻塞；真实业务联调及生产发布未执行，既有 UI 演示仍为 MOCK_ONLY。PR #15 保持待审，不合并 main。NEXT_ACTION：需要上线时，单独确认目标环境及部署授权。以下保留历史证据，以本节为最新执行状态。

## 2026-11-18 · BEE #11 完整构建与 Harbor 推送

任务 `PORTAL_BEE_BUILD_V1`。用户最终范围为最新前端版本的干净镜像上传；推送后结束，不执行 pull 或上传后检测。#11 使用公司 GitLab 干净 checkout，前端树 `ac10715713915276a99ca3f5c98aa3a11eaf169b` 与已合并 PR #14 的 main 一致，未改业务代码。随后按用户要求将工作分支更名为 `build/portal-bee-static-build`；更名/文档提交不冒充 #11 实测源码。

| 项目 | 实际结果 |
| --- | --- |
| BEE | #11 / ID 1342535；2026-11-18 19:09:20（页面时间）；slave-node212；SUCCESS |
| 实测源码 | `2c3f72162de3856700cc73a0196562da957410ba` |
| Core API 依赖 | `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，本轮未实联或修改 |
| 工具链 | 公司 Node v24.21.0 / pnpm 11.19.0 |
| 前端 / TypeScript / Vite | 26 文件、201 项 PASS / PASS / PASS |
| 静态输出 | 22 文件；Docker 内逐文件 SHA256 与当次输出相同 |
| 静态包 SHA256 | `e7bcf8417008f099faac0131657b67ed94bc99469f2f4553b7b5c18039bccdcb` |
| 容器上下文包 SHA256 | `4c2d57b6113aaae50112fff1af7a4e17cfdd4601917fce11df43f1769388a17c` |
| 公司基础镜像 | `ic-harbor.baozun.com/ic/nginx@sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9`，元数据版本 1.29.1 |
| 最终镜像 | `ic-harbor.baozun.com/rsc-1zu/rsc-1zu_ops-portal:2c3f72162de3856700cc73a0196562da957410ba-bee11` |
| push 返回 digest | `sha256:525512a773286a5c7d612e12bad0b6a642554d2a4ea88b6425f370e7139abdc6` |
| 构建镜像 ID | `sha256:5b78778678eb93aa4d934dc1d8d0a5381a72f2025120113f99af0a293c53fb28` |
| 上传前容器验证 | UID 101、只读根、无网络/宿主端口、临时 /tmp、nginx -t、Docker health PASS |
| 上传前 HTTP 验证 | 健康/SPA深链/index/JS 200，缺失资源与 .env 404，/api 与品牌 API 503 JSON；缓存响应检查 PASS |
| 上传后检测 | NOT_RUN_BY_USER_REQUEST，无 pull、运行或仓库扫描 |

Docker 上下文只允许配置及 frontend/dist，不包含仓库、测试夹具、开发依赖、凭据或本地配置。基础镜像层沿用公司 ic/nginx；没有自动安装运行工具，没有读出节点 registry 凭据，没有删除共享镜像。镜像推送使用公司节点既有认证；日志中的跨仓库层复用为 Harbor 去重，不是复制其他应用源码。

最终日志：`D:/AI_DEV/artifacts/ops-portal/harbor-20261118/bee-1342535.txt`；归档在 Jenkins 的 `dist/bee/11-2c3f72162de3856700cc73a0196562da957410ba/`，包含两包、摘要、build-info、image-inputs/static/smoke/push/result。历史 #8 被 BEE“小蜜蜂”终止为 ABORTED；#9/#10 环境调查及静态构建成功，不冒充镜像上传。Vite 既有 chunk 警告和 jsdom Canvas 提示保留，未计作测试失败。

修改 Jenkinsfile、Dockerfile、tools/bee-build-image.sh；README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、目标卡及本报告同步。API_CONTRACT / DATABASE 为 DOCS_NO_CHANGE。分支更名只改 Jenkins/脚本的分支约束，镜像内容未变；本轮不重新构建或覆盖 #11。

分支迁移收尾：GitHub 与公司 GitLab 均已创建 `build/portal-bee-static-build` 并移除原构建分支；删除前已核对新分支包含原分支提交。公司 GitLab 的默认分支已切换，原保护规则保持 Maintainers 可合并/推送、禁止 force push。[Draft PR #15](https://github.com/srinnnn/ops-portal/pull/15) 接替已关闭、未合并的 PR #13，main 未变。BEE Jenkins 配置工单 [2996933](https://bee.baozun.com/singedetails?id=2996933&menuEntry=my-request) 请求将规则改为 `master|build/portal-bee-static-build`，Git 地址和 Jenkinsfile 路径不变；当前为 PM 审批中，页面没有可用审批按钮，不能写作已生效。没有触发新的构建或镜像检查。最终文档提交及双远端 HEAD 绑定到上述证据目录的 `delivery.json`，不替代 #11 实测源码。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；`COMPANY_BUILD=PASS`；`HARBOR_PUSH=PASS`；`RELEASE_CANDIDATE=BUILT_NOT_RELEASE_APPROVED`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。无生产部署、BEE 发布/版本登记或真实 Core/UAC/SIT。没有重新浏览器验收；本轮是实际公司构建，不称 SIT PASS；既有界面预览仍为 MOCK_ONLY。本地运行入口本轮 NOT_VERIFIED，所有既有 worktree 和证据保留、不清理。下一步由 PM 完成 BEE 分支更名工单审批。

## 2026-11-18 · 公司 NVM 工具链与 BEE #7 成功打包

任务 `PORTAL_BEE_BUILD_V1`，分支 `codex/portal-bee-static-build`。用户要求参考 Core 成功方式并确认在 Jenkins 主机选择工具链：只读核对 Core #11 的主机编译、运行镜像打包、push/pull 证据后，Portal 显式加载公司 NVM 选择 Node 24，不依赖默认 PATH，也不要求 base-norm 内提供编译工具。#5 找到 NVM 入口；#6 首次完整构建通过；#7 增加归档包摘要自检与日志输出后再次成功。

| 项目 | 实际结果 |
| --- | --- |
| 已合并业务 main | `a30b1d3cef3c22a584f978ab2bfaf07a755c748a`（PR #14） |
| #7 实测源码 | `a8249b8c938370689f3c7b960b917bd2c710ae9b`，公司 GitLab 干净 checkout |
| 前端树 | `ac10715713915276a99ca3f5c98aa3a11eaf169b`，与已定版 main 一致 |
| Core API 依赖 | `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，本轮未修改或实联 Core |
| BEE | #7 / ID 1342473；2026-11-18 18:27:44（页面时间）；slave-node211；SUCCESS |
| 工具链 | 公司 NVM Node v24.21.0；Job 内 pnpm 11.19.0；没有修改共享默认版本 |
| 锁定依赖 / TypeScript | PASS / PASS |
| 前端全量测试 | 26 文件 / 201 项 PASS（公司节点实际执行） |
| Vite / 静态文件 | PASS / 22 个 |
| 静态包 SHA256 | `a62cb21b480f7dab399578c6774df512ca41d7fe33fce8ef59c33a952b34f431` |
| 容器上下文包 SHA256 | `567fe54461214acab770ffbe0e3f51fd0e95ff504fa8ff6342982244fa239ab8` |
| 摘要复验 / Jenkins 归档 | 两包 sha256sum -c PASS / PASS |

归档目录为 `dist/bee/7-a8249b8c938370689f3c7b960b917bd2c710ae9b/`，包名分别为 `ops-portal.tar.gz` 和 `ops-portal-container-context.tar.gz`。本轮只从 BEE 日志回读摘要，未把包下载到开发者电脑；#6 的 BEE 工作空间查看返回已清理，不影响 #7 日志中的校验/归档结果。脱敏完整日志 `D:/AI_DEV/artifacts/ops-portal/merge14-bee-20261118/bee-1342473-complete.txt`，本次收尾提交及双远端回读由同目录 `delivery.json` 绑定；最后的文档提交不冒充实测源码。

日志保留 npm 既有 home 配置警告、jsdom Canvas 未实现提示及 Vite use client / 大于 500 kB chunk 警告，未隐藏，也未将其计作测试失败。前端代码、锁文件、Core API 和权限没有变化；本轮不重跑浏览器视觉或真实 UAC/SIT。UI 历史证据仍为 MOCK_ONLY，构建证据为 COMPANY_BEE_ACTUAL。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；`COMPANY_BUILD=PASS`；`BUILD_ARTIFACTS=ARCHIVED_WITH_SHA256`；`RELEASE_CANDIDATE=NOT_APPROVED`（运行镜像与目标环境验收尚未完成）；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。没有 Portal 镜像构建/Harbor 推送、SFTP 上传、版本登记或部署。PR #13 保持 Draft，仍需确定公司静态运行镜像与发布方式；构建成功不等于可发布或已上线。

最终配置变更是 Jenkinsfile 和 `tools/bee-select-node.sh`；README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、目标卡及本报告按实际状态更新。API_CONTRACT / DATABASE 为 DOCS_NO_CHANGE，无接口或数据变化。下一步审核 PR #13 的公司构建结果并确定静态承载方式。

## 2026-11-18 · PR #14 合并、公司构建及基础镜像实测

用户授权合并及公司构建，PR #14 已合并至 main `a30b1d3cef3c22a584f978ab2bfaf07a755c748a`。将 main 合入既有 `codex/portal-bee-static-build`，生成 `cb6d726629c2f119b9e8a0d21af169c7b9c36873` 并推送 GitHub 和公司 GitLab；前端树与定版 main 相同。两份文档的合并冲突保留双方历史；没有重写业务代码。

BEE #2 / ID `1342376`，2026-11-18 17:47:43（页面时间），实际节点 `slave-node216`。已读取 Jenkinsfile 和 checkout 的完整 SHA 为 `cb6d726629c2f119b9e8a0d21af169c7b9c36873`；环境预检输出 `/service/software/node_10/bin/node`，随后 `command -v pnpm` 返回失败。Node 版本命令尚未执行，不以目录名声明实际版本。安装、类型检查、前端测试、Vite、归档均 SKIPPED；最终 FAILURE，无静态包或 SHA256。

用户随后提供 `ic-harbor.baozun.com/ic/base-norm:v0.1` 要求试用，临时增加只读、无网络、无宿主挂载的公司镜像工具链探测。#3 / ID `1342413`、源码 `d396c57abb6b70ec4905b5cdede774f4615f9b4b` 已拉取成功，但诊断命令的摘要格式模板类型不兼容，尚未执行容器探测；修正后执行 #4，未将诊断语句错误当成镜像失败。

最终 #4 / ID `1342414`，2026-11-18 17:58:30（BEE 页面时间），源码 `6803988762a60eb49ef9dce7292e55d90634a382`，节点 `slave-node212`，Docker 26.1.3：

| 验证项目 | 实际结果 |
| --- | --- |
| Harbor 拉取与容器启动 | PASS |
| 镜像仓库 digest | `sha256:94c729f9774b3e29187cb481756e489bddb7212e1bae6c3412e7abc84f6fbab2` |
| 镜像 ID | `sha256:bd871a479d4b7ee119f584b1d00fd92f118db4b5067e48c2d3cf353fe47880c2` |
| 容器命令检查 | PATH 内 node、pnpm、npm、corepack 均 NOT_FOUND；未扫描所有目录，不扩大结论 |
| 原宿主构建预检 | FAIL：缺少 pnpm |
| 依赖安装 / TypeScript / 前端测试 / Vite / 归档 | SKIPPED |
| 公司静态包及包 SHA256 | NOT_CREATED；镜像 digest 不是 Portal 构建包哈希 |

证据目录 `D:/AI_DEV/artifacts/ops-portal/merge14-bee-20261118`；#2 脱敏日志为 `bee-1342376-log.txt`，#3 为 `bee-build3-initial.txt`，#4 完整日志为 `bee-1342414-complete.txt`。探测后移除临时阶段，Jenkinsfile 恢复到 `cb6d726` 原流程；不自动安装工具、不修改共享构建节点、不替换 Nginx 运行镜像。此次构建分支的前端树与已合并 main 一致，无业务源码变化。收尾提交及双远端 SHA 由外部 delivery.json 绑定，不将收尾文档提交冒充 #4 实测源码。

本增量修改 Jenkinsfile、PORTAL_BEE_BUILD_V1、CHANGELOG 和本报告。README / ARCHITECTURE / API_CONTRACT / DATABASE / DEVELOPMENT 为 DOCS_NO_CHANGE：最终使用方式、架构、契约、数据及构建流程未变，仅增加公司执行证据。静态检查仅验证恢复后的 Shell 语法、Git 树及差异，不代表公司构建通过。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`，`COMPANY_BUILD=FAILED_ENVIRONMENT`，`RELEASE_CANDIDATE=NOT_CREATED`，`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。既有本地 201 项通过不替代公司测试。Core/API/数据库/前端交互未变；剩余工作为确认公司可用构建工具链，完成真实公司测试与打包。

## 2026-11-18 · PR #14 用户视觉定版确认

任务 `PORTAL_LOGO_STARLIGHT_V1`；仓库 `srinnnn/ops-portal`，分支 `codex/portal-logo-starlight`。用户明确回复“可以按照这个定版”，本轮视觉状态为 `ACCEPTED_BY_USER`。固定视觉实现提交：`c21e2bfae6eb7bcf42decf0c601bd6a7c92a8e5d`；前端 Git 树：`ac10715713915276a99ca3f5c98aa3a11eaf169b`。

定版内容为欢迎页同源轨道、象牙白/珍珠灰及协调点缀、清晰稀疏星点、5 分钟旋转周期，以及 94×50 CSS px Logo / 13px 品牌名。本次只更新目标卡、CHANGELOG 和本报告，前端源码、依赖及配置未变；核对前端树一致后沿用 26 文件 / 201 项测试、TypeScript 及既有增量浏览器证据，不冒充本次重跑。README / ARCHITECTURE / API_CONTRACT / DATABASE / DEVELOPMENT 为 DOCS_NO_CHANGE：使用方式、架构、契约、数据与启动流程均未变化。

本地入口沿用 `https://127.0.0.1:29475/brands`，本次未重新操作浏览器或启动服务。验证环境仍为 `MOCK_ONLY`；`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`，`RELEASE_CANDIDATE=NOT_CREATED`，无构建包 SHA256，`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。视觉验收已完成，独立 PR 审核仍待完成；本次不合并、不触发 BEE 构建或部署。下一步审核 [PR #14](https://github.com/srinnnn/ops-portal/pull/14)。文档提交和远端回读记录保存到本机 `D:/AI_DEV/artifacts/ops-portal/logo-starlight-20261118/visual-acceptance`，保留此前证据原文件。

## 2026-11-18 · PR #14 旋转速度与星点清晰度增量

任务 `PORTAL_LOGO_STARLIGHT_V1`；`srinnnn/ops-portal` / `codex/portal-logo-starlight`，起点 `a1fc02e112c0a3036a97a176bf3466f80beec2a8`。用户反馈旋转过慢、容易误认为屏幕灰尘。本次在同源星场基础上，将工作区周期从 24 分钟缩短至 5 分钟；取消 155 个静止背景点，筛去细碎暗点，保留欢迎页轨道中的较清晰星点子集，增加白色中心与少量清晰星芒。欢迎页的默认 3200 粒子、背景点、转速及交互不变；无 CSS 布局、品牌、权限或 API 变更。

验证：26 文件 / 201 项全量测试 PASS，TypeScript PASS。相关回归同时检查同源位置子集、工作区没有静止背景点、5 分钟周期及后台恢复、减少动态效果、卸载和欢迎页默认行为。Ego 最终实测约 1.22°/秒，1184×872 CSS px 无横向溢出、26 品牌正常；减少动态效果在本次第一轮实测前后角度均为 0.1145 弧度，随后只进一步降低粒子密度，未改启停逻辑。浏览器为 MOCK_ONLY，未重跑真实 Core / SIT / UAC。

证据目录：`D:/AI_DEV/artifacts/ops-portal/logo-starlight-20261118/clarity`，包括 `tests-final.json`、`browser.json`、`final-motion.json`、`brands-final.png`。截图和实际运动已检查；“不再像灰尘”仍由用户最终视觉验收决定，不用技术测试替代审美确认。源码、前端树和远端 SHA 绑定见该目录提交后生成的 `delivery.json`。

修改 3 个前端文件（galaxy、WorkspaceStars 及其测试），同步 README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、目标卡及本报告。API_CONTRACT / DATABASE 为 DOCS_NO_CHANGE。HTTPS 开发预览继续运行，Ego 已恢复原视口并保留工作台。`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`，`RELEASE_CANDIDATE=NOT_CREATED`，无构建包 SHA256，`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。剩余门禁为用户视觉验收和独立 PR 审核；下一步查看动态预览并审核 PR #14。

## 2026-11-18 · PR #14 欢迎页同源星场与象牙白主题（24 分钟周期历史证据）

任务 `PORTAL_LOGO_STARLIGHT_V1`；仓库 `srinnnn/ops-portal`，分支 `codex/portal-logo-starlight`；[Draft PR #14](https://github.com/srinnnn/ops-portal/pull/14)。在第一版提交 `de111e7930564ae081bb2f20ec7d1a271d04ef8a` 上落实用户三条后续批注。中央 DEVELOPMENT / GRANTED 和 Core API 依赖 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd` 不变。

用户否定了本地提交 `cff1c01` 的模糊金色漩涡，该方案的技术测试不作为视觉通过证据。最终 `WorkspaceStars.jsx` 直接调用欢迎页 `galaxy.js`，共用 3200 个粒子的分布、大小层次与轨道，只为工作区传入象牙白主题、1440 秒旋转周期和启停状态。粒子配色为银灰、灰蓝及少量浅香槟色，移除额外模糊旋臂与光晕；欢迎页的默认配色、32 秒周期、聚合和交互保持原值。

工作区绘制上限 20 fps；页面隐藏或进入欢迎页时暂停，减少动态效果时静止；卸载清理 ResizeObserver、可见性监听与帧请求。CSS 将功能面板、空状态、工具轮播墙及相关选择态统一为象牙白、珍珠灰及灰蓝点缀。上一版 Logo 94×50px、文字 13px 保留，无品牌、权限或接口变化。

| 验证 | 本次实际结果 |
| --- | --- |
| 前端全量 | 26 文件 / 201 项 PASS；含 6 项同源粒子几何、慢转及后台恢复、减少动态效果、欢迎页暂停、清理和欢迎页默认交互回归 |
| TypeScript | `pnpm typecheck` PASS |
| 星系转速 | Ego 实测约 6 秒角度从 0.9501 到 0.9763 弧度，约 0.2499°/秒，周期 1440 秒 |
| 减少动态效果 | 浏览器媒体仿真 matches=true，间隔 1 秒前后角度均为 0.9763 弧度 |
| 工作台 | 26 品牌；沿用 Logo 94×50 CSS px、名称 13px；背景不接收鼠标，截图确认同源粒子与象牙白/珍珠灰面板 |
| 工具集 | 轮播墙 rgba(245,245,240,0.92)，移除原绿色大色块，Logo 与名称正常显示 |
| 响应式 | 最终工作台 1440×900、866×765、390×845，工具集 1184×872 CSS px 无横向溢出 |
| 欢迎页回归 | 26 Logo，原深色 rgb(7,25,37)；暂停后前后角度均 4.4942，恢复并重播后正常聚合 |
| 浏览器范围 | MOCK_ONLY，使用原回环合成接口；不代表真实 Core / SIT / UAC。第一版搜索、键盘与权限浏览器证据保留，本次不声称重跑 |
| 本地生产构建 / 发布包 SHA256 | NOT_RUN_BY_USER_REQUEST / NOT_CREATED |
| BEE / 生产部署 / LIVE | NOT_RUN |

最终证据目录 `D:/AI_DEV/artifacts/ops-portal/logo-starlight-20261118/ivory-welcome`：`tests.json`、`motion.json`、`browser-checks.json` 与同视口欢迎页/工作台、工具集截图。旧 `rotation-feedback` 目录保留技术过程，但其视觉方案已被用户否定，不混为最终结果。Canvas 的 jsdom 既有警告不作为视觉验收。截图文件名不是视口尺寸证据，以 DOM 记录为准；Ego 截图在用户缩放下出现的外围灰色空白属于捕获区域，不是页面横向溢出。

测试和浏览器检查在提交前工作树执行，提交后由外部 `delivery.json` 绑定最终 SHA、前端 Git 树与远端回读结果。更新 README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、本报告和任务卡；API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE，无接口或数据结构变化。新增组件及测试、共享渲染器参数、本轮 CSS 和 Shell 变更均列入 PR。

本地 HTTPS 开发服务继续运行，Ego 已恢复原视口并保留工作台。`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；`RELEASE_CANDIDATE=NOT_CREATED`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。剩余门禁：用户视觉验收与独立 PR 审核；下一步查看预览、审核 PR #14，正式构建仍走公司仓库/BEE。

## 2026-11-18 · 品牌 Logo 比例与米色星光（第一版历史证据）

任务 `PORTAL_LOGO_STARLIGHT_V1`；`srinnnn/ops-portal` / `codex/portal-logo-starlight`，起点 `c61c40ae0bf9d8b3747c0e49ebd67142f2eb560e`。中央 main `ebd1452a501fa632d04ed8e23a1282d61eecde65` 已合并治理 PR #22；本轮使用 software-delivery-control 1.6.4，原 validator 校验 83 文件、0 错误。Core 依赖维持 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，本轮没有启动真实 Core 联调。

实现仅涉及 `frontend/src/layout/portal-daylight.css` 与 `frontend/src/layout/InternalShell.jsx`：目录 Logo 槽 94×50 CSS px、名称 13px；暖色星点、少量静态四角星芒及柔光。品牌选择与搜索、授权、欢迎页星系、数据及素材不变。

| 验证 | 本轮实际结果 |
| --- | --- |
| 修改前复现 | Ego 核对 26 品牌、47px Logo 宽和 15px 名称，保存 before-865.png；最初仿真视口未生效，文件名不作为实测尺寸证据 |
| 前端回归 | 25 文件 / 195 项 PASS，包含 23 项 BrandWorkspace 测试；仍有 jsdom Canvas 未实现警告 |
| TypeScript | PASS |
| 新版浏览器 | PASS / MOCK_ONLY：用户处理本地证书提示后，Ego 核对 26 品牌、94×50px Logo、13px 名称及暖色星光；2543px 全屏和 866×765、1440×900、390×845 CSS px 无横向溢出，截图已人工检查 |
| 交互与边界 | 按测试别名搜索只返回对应品牌，Enter 可选择；清空搜索恢复 26 品牌，无权限品牌显示原业务权限提示且无应用入口；背景不接收鼠标事件，减少动态效果下无星光动画 |
| Vite 生产构建 / 包 SHA256 | NOT_RUN / NOT_CREATED，遵循用户不进行本地生产构建的要求 |
| 公司 BEE / SIT / UAC / LIVE | NOT_RUN |

本机证据目录：`D:/AI_DEV/artifacts/ops-portal/logo-starlight-20261118`，包括 `browser-checks.json`、`after-866.png`、`after-1440.png`、`after-390.png`。实测源码为 `6fee717a1e9a0cc4355139f40582d7c9ef2322c0`，后续仅补交付文档；最终提交通过前端 Git 树相等核对。Ego 的自动化视口保护及用户 67% 缩放导致最初尺寸覆盖未生效；使用标准 CDP 模式后以 DOM 实测 CSS 尺寸为准，目标 865px 实际为 866px，不把失败的等待称为成功。

开发服务 `https://127.0.0.1:29475` 通过现有回环合成服务 `127.0.0.1:29474` 展示 26 品牌；该预览为 MOCK_ONLY。两次自动后台启动被审批拒绝（仅返回 blocked by policy），之后由用户自行运行预览脚本并处理开发证书信任提示；代理未关闭 TLS 校验、未修改系统信任。浏览器已恢复用户原窗口并保留新版品牌工作台，用户保持启动终端开启即可继续查看。

更新 README、CHANGELOG、本报告和任务目标卡。`DOCS_NO_CHANGE`：ARCHITECTURE/API_CONTRACT/DATABASE/DEVELOPMENT，无架构、API、数据库或项目开发配置变化；本轮临时预览脚本位于外部证据目录。无新增依赖、生产数据或凭据。

`LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST`；`RELEASE_CANDIDATE=NOT_CREATED`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。代码、自动化回归和本地合成浏览器验收完成；不登记已验发布入口。固定提交与远端回读结果由提交后的外部 delivery.json 记录，避免文档自引用 SHA。下一步：独立审核功能分支，正式构建继续由公司代码仓库/BEE 流程处理。

## 2026-11-17 · Jenkinsfile 与 Dockerfile 文件交付

任务 `PORTAL_BEE_BUILD_V1`，分支 `codex/portal-bee-static-build`；本增量开始于 `6693e9db2c669650192584f2435896bbfab0809b`，沿用文档中心 `ebd1452a501fa632d04ed8e23a1282d61eecde65` 的 DEVELOPMENT 范围。用户要求补 Dockerfile 并交付两份文件，继续遵守公司仓库构建、不本地生产构建的约束。

新增 Dockerfile、.dockerignore、deploy/nginx.conf；修改 Jenkinsfile，使其额外归档容器上下文及 SHA256。同步 README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、本报告和目标卡。Dockerfile 仅承载已构建静态资源，必须指定公司批准的 Nginx Alpine 基础镜像 NGINX_IMAGE；不自动构建/推送镜像、不部署。API_CONTRACT/DATABASE 为 DOCS_NO_CHANGE：无 API、数据结构或 Core 依赖变化。

验证证据目录：`D:/AI_DEV/artifacts/ops-portal/dockerfile-handoff-20261117`。流水线 3 段 Shell 的 bash -n、Dockerfile 两条 RUN 的 Shell 语法及 ENTRYPOINT/CMD JSON 检查 PASS。直接提取真实归档命令，在隔离合成 frontend/dist 上验证两种包目录与 SHA256 回读 PASS，数据为 MOCK_ONLY。10 个变更文件的凭据模式扫描及 git diff --check PASS；静态检查不能代替 nginx -t 或真实容器验证。最终配置文件 ZIP、源码 SHA 和文件摘要记入该目录交付清单；此 ZIP 不含公司前端构建产物，不是发布候选。

前端全量测试、TypeScript、Vite、Jenkins 新版执行、Docker 镜像构建、容器 HTTP/SPA/API 路由均 NOT_RUN；没有业务源码变更，未复用历史测试作为本轮结果。LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN；本轮未启动或改动已有预览服务。原 BEE `1341470` 缺 pnpm 的 `BLOCKED_BUILD_TOOLCHAIN` 仍存在。下一步由公司配置批准的 Node 24 / pnpm 11.19.0 与 NGINX_IMAGE，再执行公司构建验证；本次文件交付不表示这些门禁通过。

## 2026-11-17 · 公司 GitLab 与 BEE 首轮构建

任务 `PORTAL_BEE_BUILD_V1`；仓库 `srinnnn/ops-portal`，功能分支 `codex/portal-bee-static-build`，基线为已合并 PR #12 的 `c61c40ae0bf9d8b3747c0e49ebd67142f2eb560e`。新增根 Jenkinsfile 及公司构建目标卡，更新 README、ARCHITECTURE、DEVELOPMENT、CHANGELOG 和本报告。API_CONTRACT/DATABASE 无变化；Core 只沿用既有依赖，本轮不修改、不联调 Core。

公司仓库 `https://git.baozun.com/rsc-1zu/ops-portal.git` 初始为空。用户授权创建仅本项目 write_repository 短期 Token（2026-11-24 到期），保存到本机凭据管理器；HTTPS 认证和分支 push 已成功。构建源码固定 `8110362e0df61f94bf2f717cf07bf83e847a70bb`，公司 GitLab 与 GitHub 远端回读一致；[Draft PR #13](https://github.com/srinnnn/ops-portal/pull/13) 未合并。后续证据归档提交仅修改文档，不把新文档 SHA 冒充已执行的构建源码。

| 项目 | 实际结果 |
| --- | --- |
| 静态验证 | 3 段 Shell 的 bash -n、差异检查及变更文件凭据模式扫描 PASS；不是 Jenkins 全链路 PASS |
| BEE 分支 | 初始只匹配 master；用户授权修改后读回 master\|codex/portal-bee-static-build，重新扫描识别功能分支 |
| 公司构建 | #1，ID 1341470，2026-11-17 18:58:46；slave-node214 |
| 源码拉取 | PASS；Jenkinsfile 加载和 checkout 均为 8110362 |
| 失败位置 | Verify company build environment；node 路径为 /service/software/node_10/bin/node，command -v pnpm 返回 1。未执行 node --version，不伪报实际版本 |
| 前端测试、TypeScript、Vite | 全部 SKIPPED；历史 195 项测试不能作为本轮公司节点结果 |
| 静态包及 SHA256 | NOT_CREATED；归档阶段跳过 |
| 本地运行 | 本轮未新启服务，未修改既有预览；LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST |
| 候选/部署/LIVE | RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN |

证据根目录 `D:/AI_DEV/artifacts/ops-portal/bee-build-20261117`，包含 `pipeline-static-check.json`、`bee-branch-indexing.txt` 和 `bee-build-1341470.log`。没有邮件、SFTP、版本登记或发布步骤。未直接推送 main/master，未绕过公司构建。本轮浏览器任务由用户结束，停止后续页面操作。

下一步：确认公司批准的 Node 24 / pnpm 11.19.0 工具链或构建节点配置，之后重跑公司 BEE 流水线；当前为 `BLOCKED_BUILD_TOOLCHAIN`，不能认定构建交付完成。

## 2026-11-17 · 开发指令与 Core 联调依赖收口

任务 `PORTAL_INSTRUCTIONS_FIXTURE_SYNC_V1`；仓库 `srinnnn/ops-portal`；分支 `codex/portal-instructions-fixture-sync`；基线为已合并 PR #11 的 `d87f1118ab5191ef5ee4d70223f0171e4c864098`。修正当前 Skill 版本为 1.6.4，明确 BASELINE、PR #2 待审与无实现状态均为历史；更新夹具、探针和当前说明的 Core 依赖，未修改业务代码或 Core。

中央治理变更为 [Draft PR #22](https://github.com/srinnnn/ops-platform-docs/pull/22)，固定 SHA `c88cbcea77c5babf27e0f1ef247e0c298600143d`。1.6.4 原 validator 校验 83 文件通过，MANIFEST SHA256 `917161052799417cd581ea75ee52d352d97e877d1786b68ac17c5e5fb4b2ca4d`；中央 191 相对链接/锚点检查通过，历史记录和阶段授权 JSON 不变。该 PR 尚未合并，不能称中央 main 已同步。

| 验收 | 本轮结果 |
| --- | --- |
| A1 指令和历史 | 当前 1.6.4 与已实现基线明确，过期记录注明日期和历史范围；完整差异检查通过 |
| A2 Core 依赖 | 固定 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，离线 Go 1.27.3 构建通过；无修改 Core checkout |
| A3 HTTPS 契约 | 干净 Portal `ec64d44fd902b09023dde695cd9a6767d7a9edb8`，基线 79 次、回执 53 次请求通过；每次验证前后 HEAD 相同、工作区干净 |
| A4 前端回归 | 25 文件 / 195 项测试、TypeScript、Vite 生产构建通过；保留原有分块大小警告 |
| A5 本地运行与产物 | 两种独立 SQLite/合成 OIDC 模式从实际脚本启动，经 HTTPS Portal 代理验证；本轮服务验证后停止，证据保留 |
| A6 UI/运营流程 | NOT_APPLICABLE；前端树未变，无新页面/业务流程，浏览器未重跑 |

首次探针启动早于 Vite 就绪，0 次请求、ECONNREFUSED，失败记录保留。读取 Vite ready 后使用新证据文件重跑，79 次通过；不是放宽 TLS 或改写旧证据。探针仍校验私有测试 CA、二进制 SHA256、清单路径和干净 Portal SHA。此夹具只含两个合成品牌，不把本次通过当作 26 品牌专项。

范围为 `REAL_CORE_SYNTHETIC_OIDC_HTTPS_PROXY_NOT_COMPANY_UAC`，不是 MOCK 接口，也不是目标 SIT。公司 UAC、真实生产数据库、目标 SIT、浏览器视觉验收及 LIVE 本轮 NOT_RUN。未修改 Portal UI、认证、权限或接口，最终收口提交仅补文档；最终 SHA 通过外部 `delivery.json` 绑定，并比较运行提交与最终提交的 frontend/tools 代码树，保留原始实测 SHA。

证据根目录 `D:/AI_DEV/artifacts/ops-portal/instructions-fixture-sync`：`frontend-test.log`、`frontend-build.log`、`baseline/20261117-035257-55ce6619/core-integration-ready.json`、`receipt/20261117-040709-998f1b43/core-integration.json`。静态包 `portal-static.zip`，22 文件，SHA256 `95b38beb05786369bb8d8dee514683791a244d88f8fd230de568e1f588c383c7`。前端树 `0897d598d523093e49f77fd06ff1c37328cdf683` 与已合并 main 一致。验收机器摘录及记录绑定最终 SHA 和该静态包，结构校验不代替独立审核。

更新 AGENTS、README、DEVELOPMENT、CHANGELOG、目标卡、工具说明和本报告。`DOCS_NO_CHANGE`：ARCHITECTURE/API_CONTRACT/DATABASE，无架构、已有 API 依赖声明或数据库变化。无依赖升级、生产凭据或真实业务数据提交。`LOCAL_BUILD=PASS`；`RELEASE_CANDIDATE=LOCAL_ARTIFACT_PENDING_REVIEW`；`PRODUCTION_DEPLOYED/LIVE=NOT_RUN`。本轮两个 PR 不自动合并。下一步：独立审核 Portal 修复 PR 和中央 PR #22。

## 2026-11-16 · 全屏布局、统一色调与星系登录

任务 `PORTAL_UNIFIED_SURFACE_LOGIN_V1`；`srinnnn/ops-portal` / `codex/portal-workspace-layout`；起点 `3df2202b61d3a1ddfcb0ef3a568ed8abefbc7dfa`。本次固定源码 SHA 通过同目录提交后生成的 `delivery.json` 与产物绑定。Core API 依赖仍为 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`，无 Core、接口、权限或回调协议修改。按用户最新 AGENTS 使用 software-delivery-control 1.6.4，原 validator 校验 83 文件通过。

| 验收 | 实际结果 |
| --- | --- |
| A1 全屏顶栏 | 移除固定 1280px 居中边距。Ego 在工作台、审计、工具集、我的操作、欢迎及登录页，实际 2400 / 1281 / 390 CSS px 共 18 组无横向溢出。桌面品牌左边距及账号右边距均 24px，窄屏导航换行。 |
| A2 侧栏融合 | 品牌与管理侧栏共用暖色透明渐变、选中色；移除深色背景、延伸阴影和工作台硬边界。截图与计算样式已核验。 |
| A3 欢迎与登录 | 未登录、身份检查及服务异常使用 HeroPage。Ego 点击登录到原 `/api/core/v1/auth/login` 合成入口，503 后重新检查恢复；匿名受保护目录请求为 0。已登录欢迎进入工作台通过。 |
| A4 回归及动效 | 25 个文件 / 195 项前端测试、TypeScript、Vite 构建通过。Ego 减少动态效果隐藏星系控制且登录按钮可用；保留原 UAC 会话、权限、审计及回执回归。 |

浏览器发现并修复了登录错误提示继承旧浅底导致的对比度问题。测试保留 jsdom Canvas 提示、Motion 指令及已有 Vite 分块大小警告。浏览器预览的品牌、权限、审计、回执与匿名身份均为合成数据：`MOCK_ONLY`，真实 Core 联调本轮未重跑，公司 UAC / 目标 SIT / 用户最终视觉验收未完成。

静态包 `portal-unified-surface-clean.zip`，22 文件，SHA256 `f317e01a5988d7e3852f5cc144e0d911f26a9fe25560e6ea1718731b254e7fa1`。证据在 `D:/AI_DEV/artifacts/ops-portal/unified-surface`：全量测试、构建日志、18 组视口数据、登录请求日志、浏览器交互 JSON、截图与包内文件摘要。本地业务演示 `http://127.0.0.1:29474`，匿名登录演示 `http://127.0.0.1:29475/login`，仅绑定回环地址；后者的登录目标是明确标记的合成入口。

更新 README、ARCHITECTURE、DEVELOPMENT、CHANGELOG、目标卡及本报告。`DOCS_NO_CHANGE`：API_CONTRACT / DATABASE 没有接口或数据结构变化。候选从 Git 归档构建，复用锁定的本机依赖；临时目录 pnpm 要求重装依赖后改为直接运行既有 tsc / Vite，没有执行依赖目录清除。工作树浏览器包与归档包仅有原有 单个图形素材 的 CRLF/LF 差异及其生成文件名引用，已逐文件核对 SVG 内容、JS 和 HTML 引用，其他文件一致，浏览器证据适用性记录于 `build-comparison.json`。提交后固定 SHA、前端树及远端回读写入外部 `delivery.json`，避免自引用 SHA。

`LOCAL_BUILD=PASS`；`RELEASE_CANDIDATE=LOCAL_ARTIFACT_PENDING_REVIEW`；`PRODUCTION_DEPLOYED=NOT_RUN`；`LIVE=NOT_RUN`。范围止于功能分支 Commit/Push，不合并、不发布。下一步由用户在本地页面确认四条批注的视觉结果，再进入 PR #11 独立审核。

## 2026-11-16 · 八条浏览器批注修正

任务 `PORTAL_BROWSER_COMMENTS_8`，仓库 `srinnnn/ops-portal`，分支 `codex/portal-workspace-layout`，实施基线 `59b2f92f6c5d84aaea0941c5a50d68355156c7a0`。当前提交的固定源码 SHA 与下列构建包通过外部 `delivery.json` 绑定。Core API 依赖沿用 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`；本次未改 Core、API 或授权规则，也未重跑真实 Core 联调。

| 批注 | 完成与证据 |
| --- | --- |
| 1 / 8 工作台结构 | 固定单列品牌侧栏，Logo+名称；右侧原地切换品牌内容。浏览器选择前后均为 250px，26 品牌均保留。390px 下上下排列，目录独立滚动，移除多余空隙。 |
| 2 首页星系 | 26 个品牌均为真实图形，无长名称回退；Logo 沿两个椭圆轨道随星场转动。旋转、暂停、方向键、减少动态效果与进入工作台经 Ego 实测；旧白底图采用显示滤镜，原始素材保留。 |
| 3 品牌轮播 | 历史版本展示 26 个独立图形，0 个文字占位。新增 19 个原始素材和 2 个去底色 SVG 展示版本。逐图核对来源与摘要，其中含次级来源，详见[原验收记录](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/frontend/docs/DELIVERY_REPORT.md#L389)。 |
| 4 工具顺序 | DOM 和视觉顺序均为使用指南、运营客户端、Chrome 扩展。 |
| 5 运营文案 | 导航、页面及关联提示改为「我的操作」，保留 `/operations` 路由。状态文案不改变 UNKNOWN、COMMITTED、核验确认及写入保护语义。 |
| 6 / 7 管理页 | 与工作区共用暖米色背景与面板；侧栏重复标题移除。Ego 读回面板为 `rgb(255,254,250)`，标题节点不存在。 |

验证：`pnpm --dir frontend test --maxWorkers=2` 为 25 文件、193 项通过；TypeScript 通过；回执双开关 Vite 生产构建通过。初次全量发现旧测试仍要求 特定目录项使用文本占位，更新为真实图形并保留未知品牌回退断言后全量通过。保留 jsdom Canvas 未实现提示、Motion 指令及已有 Vite 主分块大于 500kB 警告，未将组件测试代替实际浏览器视觉核验。

Ego 实际浏览首页、工作台、工具集、我的操作、操作审计；核对 390、1281、2400 CSS 像素视口无横向溢出（按浏览器实际 innerWidth 记录，未将 Windows 缩放后的配置值当作 CSS 宽度）。品牌目录、搜索、权限空态、审计及回执均为本机合成演示，`MOCK_ONLY`。全量单测包含既有账号切换、权限边界、分页及审计/回执回归；未宣称公司 UAC 或目标 SIT 通过。

候选静态包 `portal-browser-comments-8-final.zip` 含 24 文件，SHA256：`D0451A496D70384F4612A62153A85B103A8501FFFD70F600D0A9621DBF03D3B6`。证据目录为本机 `D:/AI_DEV/artifacts/ops-portal/comment-refinements`，含测试/构建日志、浏览器 JSON、各页面截图、解包核对和提交后生成的 `delivery.json`。本地预览保持 `http://127.0.0.1:29474`，仅绑定回环地址。

文档更新：README、DEVELOPMENT、CHANGELOG、目标卡、本报告、素材来源和第三方声明。`DOCS_NO_CHANGE`：ARCHITECTURE / API_CONTRACT / DATABASE 没有新服务、接口、存储或权限协议变更；此次仅调整既有页面展示。其他仓库只读。

`LOCAL_BUILD=PASS`；`RELEASE_CANDIDATE=LOCAL_ARTIFACT_PENDING_REVIEW`；`PRODUCTION_DEPLOYED=NOT_RUN`；`LIVE=NOT_RUN`。剩余门禁为用户视觉验收、独立审核及真实目标环境验证。本任务仅 Commit/Push 功能分支，不合并、不部署；下一步在上述本地地址确认八条视觉修正。

## 以下为历史交付记录

Portal 主分支基线 `23a3a7c2bef72c6368dd31ed37279f3c9554090f`。本轮整改基于 PR #7 原审查提交 `0e469e560ff99614862221c0640f30dcc375e6a1`。新的审核提交以 [Portal Draft PR #7](https://github.com/srinnnn/ops-portal/pull/7) 和本轮归档回执为准。固定 Core 为 `5b97e4b8833ab0283e5fc8e116851d48849206ac`。独立 Portal 授权与临时 OperationGuard 方案见 [中央授权 Draft PR #14](https://github.com/srinnnn/ops-platform-docs/pull/14)。

## 验证记录

| 版本 | 验证 | 实际结果 |
| --- | --- | --- |
| 原审查提交 | 固定源码归档的前端与本地合成联调 | 156 项前端测试、TypeScript、Vite、Core Fixture BuildOnly 和 79 次合成 HTTPS 通过。合成 Core 采用内存 SQLite、MemoryVault 和隔离文件目录。 |
| 本轮整改 | OperationGuard 及前端回归 | 163 项测试通过。覆盖跨栏目、返回原页、已确认写入读回失败后换页、刷新恢复、写入在途和存储不可写。旧版本或缺失的 GET 结果不能解除锁。 |
| 本轮整改 | TypeScript、Vite、原型摘要 | 均通过。104 个原型源文件与 12 个关键动效匹配。Vite 主包超过 500 kB 的警告保留。 |
| 浏览器 | 原审查提交的证据 | 独立交互实验取得桌面与移动截图。实际 HTTPS 证书错误为 `ERR_CERT_AUTHORITY_INVALID`。完整浏览器认证、管理操作及动效录屏仍待验收。 |

恢复记录限当前标签页和管理员身份。已确认成功的对象使用既有 GET 核验。未知结果及刷新前未取得结果的写入保留锁，等待可信核验。通用 Core 只读核验契约另行评审。Core、Portal 依赖锁和发布设置保持原版本。

## PR #7 探针及权限复审

在干净的 detached worktree 重新检出 `44207e78d9e4caf8c8eec26928eae1a0b2789859`，从该检出启动 Vite 和固定 Core 夹具。原探针退出 0，JSON 记录 79 个已完成响应。工作区在探针前后均干净，Portal HEAD 相同。该检出另外运行全量前端测试，24 个文件、163 项通过。交付原始证据为 `baseline/frontend-tests.log`、`baseline/core-integration.json`、`baseline/checkout.json`。

原 47 次请求包含扩展前 40 次和末尾会话验证 7 次。加上管理读取 16 次和收尾覆盖 16 次，实际总数为 79 次。整改后的探针为每条响应标注阶段，分别断言 40、16、16、7，并校验发起及完成总数。证据记录 Portal SHA、前后工作区状态、Core SHA 与夹具二进制 SHA256。管理列表收到 404 时清空旧列表、Cursor、详情选择和编辑状态，并以组件回归覆盖。整改提交的原始日志和探针回执位于本轮证据的 `final/` 目录。

这些是本地验证。GitHub 当前无已报告检查。HTTPS 探针使用 Node 的证书信任和 Cookie 管理，采用合成 OIDC、内存 SQLite 与隔离文件目录。完整浏览器 HTTPS、公司 UAC 和真实数据库验收保持独立门禁。

## 合入与发布门禁

- 中央治理 PR 审核通过并进入中央 main 后，Portal 再进入正式合并审批。
- 普通目录 Cursor 的服务端 TTL 由 Core 单独整改。
- 核对时 Core main 为 `a2d7e9797a6f272c4e595d22852bae87764e21e4`。发布前须对当时获批的 Core 版本重跑兼容性联调。
- 公司 UAC、MySQL、PostgreSQL、NAS 未运行。HTTPS 浏览器完整验收仍为 V1 完成门禁。RELEASE、生产部署和 LIVE 未授权。

## Portal #7 · 完整独立审核整改

任务 `OPS_PORTAL_PR7_INDEPENDENT_REVIEW_REWORK`。独立审核对 `9a6b0347687e29d58cc92d4ebfd264e6a2a12f97` 标记 CHANGES_REQUIRED。实测 Portal `20e0ded6fd928453d5756c732447d4d3a1430c11`、Core `5b97e4b8833ab0283e5fc8e116851d48849206ac`，目标 Portal main `23a3a7c2bef72c6368dd31ed37279f3c9554090f`。后续交付文档提交只记录本轮证据。

| 验收 | 实际结果 |
| --- | --- |
| HTTP 202 | POST、PATCH、PUT 三项复现在旧实现上失败。整改后均通过，单次请求返回 UNKNOWN，锁交由现有门禁保留。Core 夹具的正常管理写入未使用 202，相关回归以合成 202 响应验证。 |
| 前端 | 固定源码离线锁定安装、TypeScript、24 文件 169 项测试及 Vite 构建通过。涵盖自撤超管刷新本人身份、异常 revision 拒绝和未选择品牌提示。 |
| 原型 | 缺失普通目标文件在旧校验器上误报 PASS。整改后退出失败。7 项工具测试通过。真实原型 104 个源文件、迁移目标及 12 个关键动效通过校验。 |
| 本地联调 | Core `go test -count=1 ./...` 及同源 HTTPS 79 次通过，合成 OIDC、隔离 SQLite、Portal 探针前后均绑定干净提交。 |
| 浏览器 | 本机合成 OIDC 登录后，两个未选择品牌显示「选择查看」。自撤超管后，同一页面立即移除系统管理导航，GET /me 返回原员工、版本 2 和已撤权状态，核验后清除该操作锁。 |
| 第三方声明 | 静态包内有 `THIRD_PARTY_NOTICES.md`，与仓库源文件字节一致。已核对 React Bits 上游许可证，实际内部中台分发范围仍待公司负责人确认。 |

静态包 `portal-20e0ded-dist.tar.gz` 的 SHA256 为 `15933505065559fe2bc17914a82143c1c6fab4423ae28c8956e07ad3e45ec3c7`。原始日志、HTTPS JSON、浏览器证据及产物位于本机 `D:/AI_DEV/artifacts/ops-portal/pr7-review-rework`。本轮未完成全页面视觉验收和目标 SIT。PR #14 尚待独立审核和合并，PR #7 保持 Draft 等待固定 SHA 复核。最终 Portal V1 需包含 Portal #8 持久回执和统一切换验收。生产部署、发布与 LIVE 未执行。


## Portal #8 · 已合并 Core #34 组合复验

任务 `OPS_PORTAL_OPERATION_RECEIPT_CORE34_REVALIDATION`。Portal #8 从 `ebd8a4a99984d7575155a0d74cf962725ae847dd` 合入 PR #7 `9a6b0347687e29d58cc92d4ebfd264e6a2a12f97`。实测源码为 Portal `f4f6d9d11b9eda48b36d7f677eaa959992d3e139` 和 Core main `1003ac125710b145c0e31e162dee96bff0f31b05`。后续交付文档提交仅记录同一代码版本的证据。上一节 PR #7 的浏览器结果为其历史记录。

| 验收 | 实测结果 |
| --- | --- |
| 前端 | Windows 本地从干净归档运行 `pnpm install --offline --frozen-lockfile`、`pnpm typecheck`、`pnpm test`、回执开关启用的 `pnpm build`。25 个测试文件、171 项通过，含 PR #7 的管理列表 404 回归。保留 Vite 分块告警。 |
| Core | Go 1.27.3 离线归档编译，`go test -count=1 ./...` 通过。使用合成 OIDC、隔离 SQLite 与本地文件目录。 |
| 回执 HTTPS | 53 次发起与完成。两个独立 Cookie 会话恢复合成 503 `UNKNOWN`，核对原操作仅产生一个业务对象、门禁拒绝新写入、外部员工不可读取、本人确认可同步。上传文件名和对象版本读回、自撤超管后的重新登录均通过。 |
| 基线 HTTPS | 79 次发起与完成。阶段计数 40 / 16 / 16 / 7。管理读取、文件链路和旧路径回归均通过。 |
| Ego Lite | 用户处理本机证书提示后，浏览器完成合成登录。注入提交回执丢失后，两个标签页均锁定新提交。退出后接口返回 401，另一标签页重登找回原回执并核验，原标签页读回相同确认时间。Multipart 文件名、哈希、版本及回执确认通过。自撤超管重登后管理接口返回 403，本人仍可核验并确认。 |

前端静态包 `portal-f4f6d9d-receipt-dist.tar.gz` SHA256 为 `46a8d98ac61cda21baa2cb455cbcc4f4f74e3e4a113f26a70e24b0d18e2a7aa3`。回执模式 Core 合成夹具二进制 SHA256 为 `f81ee9d37160400a924b686bafac49bdb038d5a5eb4b9e95bf8e63cf95489b9b`。Portal 无数据库结构变更。

`LOCAL_BUILD=PASS`。本机合成环境验收完成，目标环境、物理跨设备、公司 UAC、正式存储及双数据库部署在本轮未测。正式候选待独立审核和目标环境验证。Portal #8 保持 Draft，RELEASE、生产部署和 LIVE 未执行。

## Portal #8 · 旧 OperationGuard 迁移复审整改

任务 `OPS_PORTAL_OPERATION_RECEIPT_LEGACY_GUARD_REWORK`。独立审核对 `8ee01a1b0faf4929f261d36920ac82be683b68dc` 标记 CHANGES_REQUIRED。以 Portal #7 `9a6b0347687e29d58cc92d4ebfd264e6a2a12f97` 为 PR 基线，复验源码为 Portal `8ff3c5701b36896e0eccf4b5bf27e83ffb43a5d1` 和 Core main `1003ac125710b145c0e31e162dee96bff0f31b05`。后续交付文档提交只记录实测结果。

| 验收 | 实际结果 |
| --- | --- |
| 复现及定向回归 | 在旧实现新增前三项回归，三项均失败。修复后 35 项定向测试通过。四项新增回归覆盖旧 `unverified` 刷新后保留、旧 `applied` 版本不足时保留且匹配后清除、损坏记录、提交前才发现旧记录。 |
| 前端 | 干净归档离线锁定安装、TypeScript、25 文件 175 项测试及回执双开关构建通过。Vite 仍报告分块告警。 |
| Core 与 HTTPS | 固定 Core 独立 Go 测试通过。隔离 SQLite、合成 OIDC 与同源 HTTPS 下，回执模式 53 次与基线模式 79 次请求全部完成并通过，分别绑定干净 Portal SHA 与夹具哈希。 |
| 浏览器 | Ego Lite 使用本机合成身份及隔离夹具。原标签页的合成旧 `unverified` 记录跨刷新和审计往返保留且提交保持禁用。另一个标签页的 `applied` 记录在原对象版本不足时保留，匹配版本读回后清除，原标签页的旧锁仍在。 |

前端静态包 `portal-8ff3c57-dist.tar.gz` SHA256 为 `55b2a238b9437378abe7a40e3d0448abea09e3da59ce6d46d62da8bdcbfa9685`。原始日志、HTTPS JSON、浏览器证据和包位于本机交付目录 `D:/AI_DEV/artifacts/ops-portal/pr8-legacy-guard-rework`。

旧记录保护依赖同一员工、同一源的原标签页记录。管理审计提供只读核对入口。结果未知时仍交负责人处理，Portal 保留原记录。正式候选待独立复审及目标环境验收，Portal #7 和 #8 各自保留审核门禁。生产部署、发布和 LIVE 未执行。

## Portal #8 · 实际 main 与冻结 Core 组合复验

任务 `OPS_PORTAL_PR8_MAIN_396D1114_REVALIDATION`。Portal #8 从 `aabcc8ef98748a3378bbb21c0074be05b5e7c325` 合入实际 main `396d1114d6be469404f05a4c33b5618cdabf32c7`。实测 Portal `fd52fc9023d7ec5354383d49bfdd5397d1dfad29` 与 Core 冻结 main `e465139fe06d7ded6a645701f33bcd39446072e9`。Core 基线包含 #34 回执实现及 #35 的 OIDC 会话和数仓状态整改。

| 验收 | 结果 |
| --- | --- |
| 前端 | 干净归档离线安装、TypeScript、25 文件 180 项测试与双开关构建通过。测试覆盖 HTTP 202、旧标签页恢复和自撤超管。原型工具 7 项、104 个源文件和 12 项动效核对通过。 |
| Core 与同源 HTTPS | `go test -count=1 ./...`、回执模式 53 次、基线模式 79 次请求通过。证据绑定干净 Portal 和 Core SHA，环境为合成 OIDC 与隔离 SQLite。 |
| 本机浏览器 | 本机合成管理员登录后实测通过。旧 `unverified` 刷新和审计往返后仍锁定，旧 `applied` 版本不足时保留、匹配后才清除。合成提交响应丢失后两个标签页均阻止新提交，退出后返回 401，重登找回同一回执，两个标签页读回相同确认时间。Multipart 文件名、哈希、版本和显式确认通过。自撤超管后重登，管理接口返回 403，本人回执可读回并确认。 |

静态包 `portal-fd52fc9-dist.tar.gz` SHA256 为 `a63ac80fc7a3dda7501ebe244c34997ce78311d09285f7de77061ac37806014f`，第三方声明与仓库文件哈希一致。原始证据位于 `D:/AI_DEV/artifacts/ops-portal/pr8-main-396d1114`。独立审核以固定 Draft Head 为准。正式分发、目标 SIT、生产部署和 LIVE 仍待各自门禁。

## Portal #9 · 独立复审与交付证据

归档任务 `OPS_PORTAL_PR9_DELIVERY_EVIDENCE_CLOSEOUT`。最终独立复审固定 Portal `515d767b28a2870710aad975ff7dbc44397af8c9`，PR 基线为 `5337bfd088c62132618074fe71fbd44e8c300e5b`。Core 依赖为 `138792565819ffdd4f7844e5dde9a0496892efa4`。独立复审通过业务代码，遗留 P2 为交付证据归档和门禁措辞。

Core V1.0 `GET /statistics/audit-summary` 驱动三张审计卡片和北京时间 24 小时趋势。最新失败与普通明细分别分页，筛选或翻页不改变汇总。员工数为 `null` 时显示「暂不可统计」，覆盖不完整时显示说明。401/403 清理审计数据、Cursor 和在途请求，页面恢复时重新鉴权。

| 验证 | 固定版本及结果 |
| --- | --- |
| 前端 | `515d767b` 的 25 个测试文件、185 项全部通过。TypeScript 和启用回执及回执上传的 Vite 生产构建通过。`c6e5baa` 的 180 项为接入审计汇总前的结果。 |
| Core HTTPS | Portal `7361c100850fd66ed52f3a7f027fadcd997c5538` 与上列 Core 在隔离 SQLite、合成 OIDC 和同源 HTTPS 环境下通过 25 次合成请求，覆盖汇总、权限、Cursor 重试与失效及旧接口兼容。 |
| 浏览器 | 沿用 `7361c100` 的合成 API 验证，覆盖 1183、390 和 320 像素视口、三张卡片、员工数 `null`、两路分页与汇总稳定性。本轮未重跑浏览器。浏览器直连本地 Core 受证书信任限制。 |
| 静态构建包 | `portal-515d767.zip` 含 21 个文件，逐文件 SHA256 与 `7361c100` 的构建产物一致。压缩包 SHA256 为 `5958864AFDB4041609E2815BD33625CF2E80BF60E87CEEA058987285A2ED40B1`。 |

本机证据位于 `D:/AI_DEV/artifacts/ops-portal/portal-pr9-review-closeout` 和 `D:/AI_DEV/artifacts/ops-portal/portal-audit-consumer`。104 个原型源文件和 12 项关键动效的核对属于历史验证，本轮未重跑。

`LOCAL_BUILD=PASS`。静态候选包已生成。全页面视觉验收、公司 UAC 和目标 SIT 未执行，React Bits 内部分发许可待负责人确认。生产部署未授权，LIVE 未运行。运行中项目、今日新建任务等其他运营看板数据及工具包发行仍待接入。PR #9 待正式合并审批。

## Portal · 超管与员工品牌目录

任务 `PORTAL_BRAND_DIRECTORY_SUPERADMIN_ADAPTATION_V1`。Portal 基线 `c03a6564a0bb71474f2dbc5c735149ef69271994`。固定构建源码 `a4cf6e2c43ac5f386f31549806e8431e62d57f64`，Core API 依赖 `e59a1ae83b096dadcf0b72a722ffd4ba7db78cdd`。Core 从固定源码构建，在独立 SQLite 中执行其自带的品牌初始化流程，使用合成 OIDC。Portal 没有品牌或别名主数据副本。

| 验收 | 本次结果 |
| --- | --- |
| 超管目录 | `/admin/brands` 由 Core 返回 20 + 6 条，26 个不同的 ACTIVE 品牌全部在 Portal 组件中展示。超管未配置品牌成员关系。 |
| 普通员工 | `/brands` 仅返回夹具授权的一个品牌。Portal 未发起管理目录请求，Core 对普通员工直接访问管理目录返回 403。 |
| 搜索 | 旧版夹具验证展示名及别名指向同一对象，两个组合查询各自返回两个独立 ID。官方名称由 Core 专项测试覆盖。详见[原查询对照表](https://github.com/srinnnn/ops-platform-v2/blob/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/frontend/docs/DELIVERY_REPORT.md#L517-L518)。 |
| 权限 | Core 对超管返回已开通夹具应用的操作，但品牌成员关系 `effective=false`。Portal 保留主数据和品牌管理入口，阻断工作台应用按钮及直达页面。普通员工对未授权品牌的权限读取返回 404。组件回归覆盖身份切换、退出、401/403、在途取消、迟到响应、失败与重试。 |
| 前端与 Core | 27 项定向测试、25 个文件共 191 项全量测试、TypeScript、Vite 构建均通过。另有 32 次本机合成 HTTPS 请求及两项 Portal 组件对同一个真实 Core 夹具的验证通过。 |
| 浏览器 | Ego Lite CLI 当前不可用，Chrome DevTools 导航报告 `ERR_CERT_AUTHORITY_INVALID`。浏览器交互未验。解包后的静态入口经本机 HTTPS 返回 200，响应与归档入口字节一致。 |

`portal-a4cf6e2c.zip` 含 21 个静态文件，解包逐文件校验通过。SHA256 为 `F1CF33B4513CBA6F9A01D5F249DBB2F55DADF8CC4B3773A6688EB8A3E3B5F5FD`。构建启用了现有操作回执及回执上传开关，Vite 保留主分块超过 500 kB 的警告。证据位于本机 `D:/AI_DEV/artifacts/ops-portal/brand-directory-v1`。

`LOCAL_BUILD=PASS`。静态候选包已构建，等待独立审核和浏览器验收。目标 SIT 与公司 UAC 未运行，生产部署未授权，LIVE 未运行。此次为 Portal 只读消费调整，无数据库变更。
