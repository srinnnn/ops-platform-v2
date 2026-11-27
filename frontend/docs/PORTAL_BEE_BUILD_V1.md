# PORTAL_BEE_BUILD_V1 — 公司静态资源构建接入

历史环境地址已换为保留示例。原始记录留在对应源仓。 / Historical environment addresses use reserved examples. The source repository retains the original record.

## 2026-11-19 · 修复验证及 SIT 发布成功

实测源码 `318c0a8ca01730aaa24219ddb5cea8860044cf32`，BEE #6 / 1343628（slave-node216）SUCCESS；TypeScript、26 文件 / 201 项测试、Vite、22 个静态文件、原运行目录与只读模式、完整原始 postStart/preStop、权限越界拒绝、启动错误传播均通过。镜像 `318c0a8` 已推送上海 ACR，digest 为 `sha256:a94f7359d425ca7b8a9ce83228adc877a30bc431d4bf18c199acdb941ca0552e`。流水线在 push 后结束，不新增上传后检测。

用户授权的 CLI SIT 发布 1033226 返回 status=0 / 发布成功；两个新 Pod `68c94d449b-xzrrp`、`68c94d449b-s2vs5` 均 Ready、重启数 0，最终复核持续就绪 5 分 19 秒，实际镜像 digest 一致。两 Pod 当前事件均为 Normal，无 FailedPostStartHook / BackOff；平台原始 lifecycle 保留。A8 启动兼容与 A9 双副本健康验收通过；preStop 的精确命令在公司隔离容器通过，未在健康 SIT 副本上额外执行终止测试。域名访问、UAC/Core 业务链路及生产 LIVE 不在此次通过结论内。

证据保存在 `D:/AI_DEV/artifacts/ops-portal/sit-hook-fix-20261119/`，完整身份与产物 SHA256 见交付报告。下文为实施过程与历史记录，其中“待验证”不代表当前状态。

## 2026-11-19 · 生命周期兼容修复继续

公司 #5 / 1343624（slave-node210，源码 `987d7342a602a882ba8ac1dfee3407d099a1dfb3`）取证完成：固定 base-norm 为 Alpine 3.11.6，vmuser=700:700，sudo 1.9.0、NOPASSWD ALL；固定 nginx 为 Debian 12、sudo 1.9.13p3，有 useradd/groupadd/visudo，无 vmuser/UID/GID 700。保持已验证的 Nginx 基础镜像，补齐无登录密码的 vmuser=700:700，不复制无限制 sudo 权限。新增 sudoers 仅匹配已观察 Portal/SIT 的四个命令及固定路径，动态段仅 IPv4 数字段；不允许 shell、其他路径或参数，构建执行 visudo 校验。SIT 钩子清理的 production 别名是该容器内固定路径，规则不授权其他生产钩子或部署。

`deploy/ops-portal` 为 PID 1，名称与平台 preStop 匹配，TERM/QUIT/INT 转成 Nginx QUIT 并等待退出，正常/异常退出码传播。现有上传前测试增加：UID 700/GID 0/附加组 700、独立 root-owned tmpfs（不挂宿主真实日志）、完整原始 postStart、链接与归属检查、root shell/越界路径拒绝、完整原始 preStop、启动错误传播；保留原无挂载与只读根回归。若平台开启 noNewPrivileges 或丢弃 sudo 所需 capabilities，应修订平台契约而非静默关闭限制。Jenkins 正常流程已恢复，容器上下文及摘要纳入两个新 deploy 文件。AGENT_MODE=SINGLE_AGENT，G1-G5 适用兼容/权限/运行验证，G6 无 UI 改动。API_CONTRACT、DATABASE 无变化。公司构建与 SIT 实测结果待记录，当前不能声称修复完成。

用户指示“进行下一步”，沿用已授权的 Portal 修复、公司构建和 SIT 重发范围；基线 `0a6f5187c95b9b65020747e3eaaa9c1132cfa064`。先在公司 Jenkins 只读核对固定 base-norm / nginx 镜像的 vmuser、UID/GID 700、sudo 版本及允许规则，然后对已复现缺口做最小适配。A8/A9 仍以真实钩子和 SIT Ready 为准；不修改 Core、共享平台模板或生产环境，不为通过而忽略钩子失败。临时检查流程将恢复；上传后不增加永久检测。

## 2026-11-19 · 已发布镜像的单次钩子诊断

用户明确选择“开始做第一项”：在公司 Jenkins 以 UID 700 / GID 0 检查已有 SIT 镜像的依赖和目录。任务沿用本卡，基线 `8740ab7bae47beff68e29c2ef7c4f4c952d48a2c`；中央 main `ebd1452a501fa632d04ed8e23a1282d61eecde65` 未变化，DEVELOPMENT，允许本次诊断，不扩大部署授权。Skill 1.6.4 固定清单及原校验器 PASS。AGENT_MODE=SINGLE_AGENT。

BEE 当前唯一分支 `build/portal-bee-static-build` 无诊断参数；Jenkins 网页返回 ERR_CONNECTION_CLOSED。临时将该功能分支的 Jenkinsfile 替换为仅诊断流程，经 BEE CLI 执行后恢复原文件。固定镜像 digest `sha256:01688bd4b0147ff753e684dc0ed1cf74661aa02d7cc3d437f51180a49c0f5796`，核对 revision 为 `76c2bfa0b9041637f1a03a834768a8fce2d5ee80`。使用无网络、无宿主挂载的短时容器，UID 700 / GID 0、附加组 700，查询 sudo、vmuser、命令及镜像目录权限，仅执行无害的 `sudo -n true`。不执行原钩子的 rm/chown，不读取凭据，不构建/推送镜像，不部署。

本次新增 A10：取得公司真实诊断输出，区分依赖缺失与宿主挂载未知，并恢复正常流水线。诊断收集完成不等于依赖检查通过；SIT hostPath 权限不能从 Jenkins 推断。README、ARCHITECTURE、API_CONTRACT、DATABASE、DEVELOPMENT 最终使用方式不变，DOCS_NO_CHANGE；本卡与 CHANGELOG 记录临时操作及真实结果。

实测 BEE #4 / ID 1343616，于 2026-11-19 19:29:56 在 slave-node211 执行，building=false / SUCCESS。临时流水线源码 `cc4c59e36ae84faab4fc22f6fa51e4e3564eecad`（由 Jenkins 日志确认；skipDefaultCheckout 导致 BEE build_version 为空，不能用其替代镜像源码）。拉取 digest 与预期一致，image ID `sha256:dfafc687fcdeb7176f4664145a912fef0a99a3776f8fa633ddd2859e4eb7a8aa`、revision `76c2bfa0b9041637f1a03a834768a8fce2d5ee80`。身份输出 uid=700 gid=0 groups=0,700。sudo 存在于 /usr/bin/sudo，运行 `sudo -n true` 报 `sudo: you do not exist in the passwd database`、退出码 1；`id vmuser` 报 no such user、退出码 1。确认 UID 700 未注册为镜像用户，且缺少钩子要求的 vmuser；这足以复现原 postStart 第一条 sudo 调用的前置失败，未把该输出冒充历史 kubelet stderr。rm/mkdir/chown/ln/pkill/nginx 均可找到。

镜像 `/service` 不存在（本次未挂载 SIT hostPath，不能推断 SIT 挂载缺失）；`/tmp/portal-nginx` 为 700:700 / 0700，对实测 UID 可写；Nginx 1.29.1。流水线已恢复为基线 Jenkinsfile 原始内容，未增加永久上传后检查，未构建/推送/部署。A10 诊断及恢复通过，A8/A9 仍 FAIL，SIT 未修复。下一步在运行镜像与平台钩子之间补齐真实用户/最小必要权限或采用获准的 Nginx 生命周期配置，再验证，不能只补目录或把钩子改为忽略失败。

证据：`D:/AI_DEV/artifacts/ops-portal/jenkins-hook-probe-20261119/bee-1343616.txt`。诊断 SUCCESS 仅表示取证脚本收集完成；钩子依赖兼容性为 FAIL。LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST，未产生新发布候选，PRODUCTION_DEPLOYED/LIVE=NOT_RUN。

## 2026-11-19 · SIT 启动适配与重新发布

用户明确批准按五步方案修复并重新发布。沿用任务 `PORTAL_BEE_BUILD_V1`，基线 `de0af41cffb0a777b5c158e8c4acfa74ed1b5cab`，功能分支 `build/portal-bee-static-build`，GitHub / 公司 GitLab COMMIT_PUSH。中央仍为 DEVELOPMENT；本次会话单独授权 Portal 在 `aliyun-sh-k8s-test-cluster` / `sit` 的配置修复、公司构建、上海 ACR 推送和发布，不扩大为生产 / Core / UAC / 业务联调授权。

已复现：发布 1032957 / bd7ad8a 的两个 Pod 均报 `/tmp/nginx.pid` Permission denied；实际 UID 700，镜像及原测试使用 UID 101。原测试挂载整个 `/tmp`，未覆盖镜像原目录。事件同时有 FailedPostStartHook / FailedPreStopHook；实际 Pod 配置包含 sudo / vmuser 日志初始化和 `pkill -15 ops-portal`。它们不在仓库 Dockerfile/Jenkinsfile 中，平台侧具体配置来源尚未确认。只读证据在 `D:/AI_DEV/artifacts/ops-portal/sit-failure-1032957/`。不将钩子内部具体失败原因猜成已确认。

REUSE：既有 Jenkinsfile、Nginx 基础镜像 digest、静态构建、镜像推送、CLI。EXTEND：Dockerfile、Nginx 可写运行目录和上传前回归。实际新 Pod 的 UID / 生命周期 / 挂载必须读回；CLI 未开放自定义钩子，不改共享模板、不伪造 sudo。Nginx 使用镜像 STOPSIGNAL=SIGQUIT 优雅退出。AGENT_MODE=SINGLE_AGENT：运行目录、生命周期和公司验证为同一依赖链。

应用级 standard_image=false 申请曾生成工单 2997475。BEE 页面明确说明“标准镜像”为“多个环境使用同一个容器镜像”，因此纠正将该开关视为钩子开关的错误判断。用户授权撤回，工单读回 ticket_status=0、approval_status=0、comment=用户撤回；standard_image 仍 true，未生效修改。当前 PM 的 CLI 和应用配置页面均未提供生命周期编辑入口。

沿用 A1–A6，新增 A7：新镜像按 UID 700、无 `/tmp` 覆盖挂载启动，原始目录权限 / 健康 / 静态资源 / 优雅停止实测通过，另保留只读根与专用临时挂载模式回归；A8：实际 Portal 配置读回，生命周期与 Nginx 匹配，不因钩子失败终止容器；A9：SIT 发布终态成功，2 个对应版本 Pod Ready，健康探针通过，观察期间重启计数不增加。DONE_WHEN=A1–A9 完成；失败保留现场，不盲目重复发布。上传后不独立拉取或测试 registry 镜像；实际 SIT 发布及运行验收属于本次新授权。

G0 当前身份/目标/授权固定；G1–G5 适用上述验收，G6 无 UI 改动。无前端、API、数据库变更；API_CONTRACT / DATABASE=DOCS_NO_CHANGE。LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST；本地仅做语法和静态验证，实际构建在公司节点。PRODUCTION_DEPLOYED/LIVE=NOT_RUN。

实测：BEE #3 / 1343430、源码 `76c2bfa0b9041637f1a03a834768a8fce2d5ee80` SUCCESS，A1–A7 PASS，上海镜像 `76c2bfa` push digest `sha256:01688bd4b0147ff753e684dc0ed1cf74661aa02d7cc3d437f51180a49c0f5796`。通过 CLI 重发 SIT 1033028，实际新 Pod 仍因 FailedPostStartHook 被平台终止；本次无 PID 权限日志，lastState exitCode=0 / Completed，运行约 11 秒，两个新副本均未 Ready。A8/A9 FAIL，SIT_DEPLOYED=FAILED；不标记五步全部完成。下一步由运维调整 Portal/SIT 发布配置中的 postStart 和 preStop，使用同一已成功构建镜像重新发布。具体请求已准备，尚未获用户提交运维工单授权。证据在 `D:/AI_DEV/artifacts/ops-portal/sit-uid700-20261119/`。

## 2026-11-19 · 上海 ACR 构建与 CLI 推送增量

用户明确要求 Portal 推送到 Core 同样的上海地址，并通过 CLI 触发构建。本轮沿用 `build/portal-bee-static-build`，不合并 main；中央 `ebd1452a501fa632d04ed8e23a1282d61eecde65` 为 DEVELOPMENT，用户本次授权公司构建与推送，不扩大到部署。AGENT_MODE=SINGLE_AGENT，一个连续的流水线修改及构建任务。

目标为 `registry.example.invalid/rsc-1zu/rsc-1zu_ops-portal:<源码SHA前7位>`，与 Core #17 的公司命名及版本规则一致。完整 SHA 继续保留在 OCI revision、构建归档及推送回执中；基础镜像仍固定为公司 Harbor 的 Nginx digest。只修改镜像目标与版本格式，保留测试、静态构建、上传前验证和无上传后检测的流程。

使用 `bee build branch list --project rsc-1zu --app ops-portal` 验证既有分支及参数，再执行 `bee build run --project rsc-1zu --app ops-portal --branch build/portal-bee-static-build`。已查询分支可构建、nextBuildParams 为空，不附加参数。沿用 A1–A5；A6 改为上海 ACR 的 docker push 成功及返回 digest，不能继承 Harbor 的历史 PASS。DONE_WHEN=A1–A6 公司实测通过并绑定源码/产物/日志；实测结果见下段。

G0 为当前授权及 Skill 完整性；G1–G5 沿用本卡对应验收，G6 无 UI 变化。API_CONTRACT / DATABASE 为 DOCS_NO_CHANGE：接口与数据结构未变化；不新增 ADR，不改 Core。

实际结果：CLI 触发 BEE #2 / ID 1343365，固定源码 `bd7ad8ab61a0f8924a009536ac1a8062c2bc3661`，slave-node211，SUCCESS；A1–A6 PASS。26 文件 / 201 项测试、TypeScript / Vite、22 个静态文件与上传前检查通过。上海镜像版本 `bd7ad8a`，push digest `sha256:7d71349eab4fd2bd1a4e33f93e1dd2e14fa1450e18df7915e6a9f302db7c4b90`。仅归档 push 回执，无上传后检测或部署。完整证据见 [DELIVERY_REPORT](DELIVERY_REPORT.md)。LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST；RELEASE_CANDIDATE=BUILT_NOT_RELEASE_APPROVED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。下文保留历史记录，以本节为最新结果。

## 2026-11-19 · 新分支重新构建与上传完成

用户明确要求“重新上传构建”。沿用本卡 A1–A6 和既有 Jenkinsfile / Dockerfile，仅在 `build/portal-bee-static-build` 启动一次公司完整构建；不改业务、流水线或分支，不执行本地生产构建、上传后检测或部署。AGENT_MODE=SINGLE_AGENT，一个连续的构建任务。

BEE 新分支 #1 / ID 1342700，源码 `fc065f4390264f0ea1de9562f69833534b0b3107`，slave-node213，最终 SUCCESS。A1 固定源码、A2 TypeScript / 26 文件 201 项测试、A3 Vite / 两包摘要归档、A4 22 个静态文件核对、A5 上传前容器验证、A6 Harbor push 返回 digest 均 PASS。镜像为 `registry.example.invalid/rsc-1zu/rsc-1zu_ops-portal:fc065f4390264f0ea1de9562f69833534b0b3107-bee1`，digest `sha256:f6d4a743b7639ff877ad6c5ccd303af1a83b6b0dfeaf0a140eef126537468faf`。

当前实际扫描及构建已识别新分支；不再以昨日待审批状态描述当前构建能力，但未据此宣称工单审批状态。新分支的 #1 不代表原 #11 历史恢复。原镜像在本轮构建前仍可见，未删除或覆盖；完整证据、边界与后续动作见 [DELIVERY_REPORT](DELIVERY_REPORT.md)。以下为历史记录，以本节为最新结果。

## 2026-11-18 · 完整镜像构建与推送完成

BEE #11 / ID 1342535，源码 `2c3f72162de3856700cc73a0196562da957410ba`，slave-node212，SUCCESS。A1–A3（固定源码、201 项测试/TypeScript、Vite/归档）通过；A4 静态输出逐字节核对与上下文限制通过；A5 上传前非 root/只读运行、Docker health 和八条 HTTP 路径检查通过；A6 按用户最终范围为 push 成功返回 digest，通过。上传后未 pull 或检测；未部署、未执行真实 Core/UAC/SIT。详见 DELIVERY_REPORT。

用户随后要求移除当前分支名中的工具前缀：工作分支改为 `build/portal-bee-static-build`，同步 Jenkins 分支约束和公司配置；#11 历史原名保留为真实取证记录。最终更名提交不冒充镜像实测源码。

用户最新收口：目标是最新版本的干净镜像上传，明确不要上传后的检测。因此 A6 改为 `docker push` 成功及其返回 digest 归档，移除上传后的 pull、ID/revision 读回和运行检测；推送成功后结束。不继承下文较早提出的上传后验证计划。

#9 的 201 项测试/TypeScript/Vite/归档成功；#10 读取公司 `ic/nginx` 实际元数据，选择明确版本 1.29.1，固定 digest `sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9`。移除临时探测，增加镜像构建、静态文件逐项 hash、只读非 root 启动、HTTP 边界、Docker health、Harbor push/pull 与 ID/源码/digest 核对。目标仓库沿用 Core 公司命名规范，仅写 Portal 仓库。当前等待该实现的 BEE 实测，不能预记 A5/A6 PASS。

用户明确要求“开始完整构建，推送镜像到harbor”。本轮在同一功能分支从 `083870abbf84036ef6b900b331411c06fe08c272` 继续；授权公司 BEE 的测试、静态包、Docker 镜像构建、隔离启动检查、Harbor 推送及 pull/digest 读回。未授权生产部署、BEE 版本/发布任务或合并 PR #13。LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST；当前中央 `ebd1452a501fa632d04ed8e23a1282d61eecde65` 阶段仍 DEVELOPMENT，RELEASE 未授权。

复用 Node 24 / pnpm 11.19.0、现有 Dockerfile/Nginx 配置及 Core 已验证的公司推送流程；不修改 Core，不复制其批量镜像删除逻辑。NGINX_IMAGE 尚待核实，先在公司节点只读查看现有 Nginx 镜像和用户给定 base-norm 固定 digest 的运行工具；浏览器访问 Harbor HTTPS 返回 ERR_CONNECTION_CLOSED，不能视作镜像仓库本身不可用。仅做有界环境取证，不读取凭据或自动安装 Nginx。

本轮沿用 A1–A4（源码绑定、全量测试、包/摘要归档、安全边界），A5 扩展为非 root / 只读容器启动、8080 健康、SPA/静态资源与 API 拒绝路径检查；新增 A6：推送 Portal 项目镜像后，pull 相同 tag，核对 image ID、OCI source label 与 registry digest。DONE_WHEN 为 A1–A6 实测通过并归档准确源码/镜像证据；不把该结果称生产部署或公司 UAC/SIT 通过。AGENT_MODE=SINGLE_AGENT：一个紧耦合的流水线及其运行验证。G1–G5 对应上述验收，G6 无 UI 改动。

#8 / 1342503 实测 base-norm 指定 digest 可拉取；PATH 及三个常用 nginx 路径未发现 nginx，未发现缓存的公司 nginx 镜像。TypeScript 完成后，测试阶段被 BEE“小蜜蜂”终止，日志最终 ABORTED；未进入静态构建、归档或镜像推送。用户补充“公司是 nginx 集群”，仍需区分公司入口/静态托管与容器内服务；不把集群存在当作镜像内已有 nginx 的证据。下一次调查仅查询公司 Harbor 公共 nginx 元数据及 base-norm 的 OS/包管理器，不读取身份凭据。

## 当前结果：公司构建通过，运行与发布未验收

2026-11-18 BEE #7 / ID 1342473，源码 `a8249b8c938370689f3c7b960b917bd2c710ae9b`，slave-node211，SUCCESS。公司 NVM 显式选择 Node v24.21.0，使用 Job 内固定 pnpm 11.19.0；TypeScript、26 文件 / 201 项、Vite、22 个静态文件、两包 SHA256 自检和 Jenkins 归档均 PASS。前端树与已合并 PR #14 / main 一致，后续收尾仅更新文档。下文按时间保存失败与诊断过程，不作为当前工具链阻塞结论。

静态包 SHA256：`a62cb21b480f7dab399578c6774df512ca41d7fe33fce8ef59c33a952b34f431`。容器上下文包 SHA256：`567fe54461214acab770ffbe0e3f51fd0e95ff504fa8ff6342982244fa239ab8`。固定源、日志位置及运行边界见 [DELIVERY_REPORT](DELIVERY_REPORT.md)。未本地生产构建、未部署、未修改 Core。

当前 A1 源码可追溯、A2 公司类型检查/测试、A3 静态构建/归档均 PASS；A4 源码与配置检查通过，包内禁止项以流水线边界约束，尚未独立解包复核；A5 容器上下文已归档，但实际运行镜像、nginx 与目标环境仍 NOT_RUN。`RELEASE_CANDIDATE=NOT_APPROVED`，不登记生产已验版。NEXT_ACTION：审核 PR #13 并确定公司静态承载与发布方式。

## 2026-11-18 · 定版 main 构建授权增量

用户明确要求“合并进main，开始打包构建测试”。Portal PR #14 已合并为 `a30b1d3cef3c22a584f978ab2bfaf07a755c748a`，将该 main 同步到既有公司构建分支 `codex/portal-bee-static-build`，保留 Jenkinsfile、Dockerfile 及公司构建历史。前端树应与已定版 main 的 `ac10715713915276a99ca3f5c98aa3a11eaf169b` 一致。
本轮范围为公司 GitLab 源码同步、BEE 的类型检查/测试/静态打包及结果取证；继续禁止本地生产构建，不触发发布、镜像推送或生产部署。先前 #1 缺少 pnpm 的结果保留，本轮是否解除以新的公司构建日志为准。GitHub 使用用户指定的 7890 代理；公司 GitLab 经该代理 TLS 失败，直连 HTTPS 保持证书校验后读取成功。
本轮 #2 / ID `1342376` 已使用 `cb6d726629c2f119b9e8a0d21af169c7b9c36873` 在 `slave-node216` 执行：checkout 成功，预检输出 `/service/software/node_10/bin/node` 后因 `command -v pnpm` 失败而退出；版本检查、依赖安装、TypeScript、测试、Vite 和归档未执行。`COMPANY_BUILD=FAILED_ENVIRONMENT`，无公司产物。证据目录 `D:/AI_DEV/artifacts/ops-portal/merge14-bee-20261118`。

用户随后提供 `registry.example.invalid/ic/base-norm:v0.1` 并要求试用。新增公司镜像探测阶段：核对 Docker、拉取镜像并记录 digest，在无网络、无宿主挂载、只读根文件系统、移除 capabilities 的临时容器内只读查询 Node/pnpm/npm/corepack。探测不安装工具、不更改 Dockerfile 的 NGINX_IMAGE、不部署；通过版本证据后再决定构建适配，不能把镜像名称当作 Node/Nginx 能力证明。此阶段是环境诊断，尚不代表已切换到镜像内构建。

探测 #3 / ID `1342413`、源码 `d396c57abb6b70ec4905b5cdede774f4615f9b4b`：slave-node212 的 Docker 版本为 26.1.3，镜像拉取成功，digest 为 `sha256:94c729f9774b3e29187cb481756e489bddb7212e1bae6c3412e7abc84f6fbab2`。新诊断命令的 `join .RepoDigests` 模板类型不兼容，尚未执行容器工具探测；修正为直接输出字段。该失败不证明镜像缺少工具。

最终探测 #4 / ID `1342414`，2026-11-18 17:58:30（BEE 页面时间），源码 `6803988762a60eb49ef9dce7292e55d90634a382`，节点 `slave-node212`：镜像拉取及临时容器启动 PASS，digest 与 #3 相同。容器 `command -v` 查询分别返回 `node=NOT_FOUND`、`pnpm=NOT_FOUND`、`npm=NOT_FOUND`、`corepack=NOT_FOUND`，仅证明当前容器 PATH 不提供这些命令，不推断镜像所有目录均无工具。随后原宿主预检仍因缺少 pnpm 失败，安装、TypeScript、前端测试、Vite 和归档全部跳过。该镜像目前不能直接作为 Portal 构建工具链；未自动安装工具或改动共享节点。

已保存脱敏完整日志 `bee-1342414-complete.txt`，撤下临时镜像探测阶段，Jenkinsfile 恢复到 `cb6d726` 的原构建流程。无新业务、依赖、运行镜像或发布配置变化。公司构建及正式产物仍为 FAILED_ENVIRONMENT / NOT_CREATED；下一步取得公司批准的 Node 24 / pnpm 11.19.0 构建镜像或节点配置，再继续公司构建。README / ARCHITECTURE / API_CONTRACT / DATABASE / DEVELOPMENT 为 DOCS_NO_CHANGE：使用方式、架构、接口、数据及最终构建流程未变化，本轮只补充真实执行证据。

## 2026-11-18 后续：参考 Core 成功链路

用户要求参考 Core 如何成功推送。只读检查 Core Jenkinsfile、Dockerfile 与已保存的 #11 / ID 1341657 日志：Core 通过 `/service/software/gvm/gvm.sh` 选择公司主机 Go 1.26.8，先编译，再将二进制复制到 base-norm:v0.1；Harbor push 后 pull，核对相同镜像 ID 与 digest。该镜像是 Core 运行底座，不是其编译工具链。Core 源码 `e8c0fcc9b4adc218d135ac6d1c24ef7809384c49` 的镜像 digest 为 `sha256:80adc3f167afb3b94d31030b8160a5721f41bf11c7aa93e211c36932c9aa69ce`，此历史证据不代表 Portal 已成功。

Portal 继续核对 `/service/software` 的已安装目录、Node 可执行位置及版本；只读、限定目录和输出数量，不安装工具、不读取凭据、不改 Core。不只凭当前 PATH 判断整个节点无工具链；结果取得后再决定显式选择方式。Portal 运行服务仍需 Nginx 或已批准的静态承载，不能照搬 Core 自带 HTTP 服务的 Go 二进制。镜像发布及运行链路未验证，当前不触发部署。

#5 / ID 1342440，源码 `ad4afb64766e723c96e3b2288cec23a80024598c`，slave-node215，实际发现 `/service/software/nvm/nvm.sh`；默认 Node 为 v10.24.1。此前限定深度的文件盘点并未列出 NVM 下全部版本，不能据此断言没有 Node 24。用户随后明确可在 Jenkins 主机选择所需工具链，新增 `tools/bee-select-node.sh` 加载该 NVM 并选择已安装 Node 24，将实际 bin 路径传给本次 Jenkins Job 的后续阶段；选择失败时打印已安装版本，不执行 nvm install 或修改默认版本。若缺 pnpm 11.19.0，使用现有公司 npm 配置安装精确版本到本 Job 的 `tmp/bee-toolchain`，不修改共享工具链或依赖锁文件。

#6 / ID 1342461、源码 `8aec6d30e72e1b17d7fc74821937839e1808eeb1`、slave-node210 实际 SUCCESS，18:21:10（页面时间）启动。Node v24.21.0 / npm 11.19.0 已存在，固定 pnpm 11.19.0 安装到工作空间；依赖锁验证、TypeScript、26 文件 / 201 项、Vite 和两包归档通过。BEE 的“工作空间”查看接口返回 `workspace已被清理，请重新构建`，无法由此回读包摘要；不把摘要未知写成失败或伪造哈希，新增归档阶段 SHA256 自检及日志输出后继续验证证据完整性。公司静态构建已通过；运行镜像与部署仍未验证。

## 2026-11-17 · 首轮公司构建与文件交付历史

日期：2026-11-17。基线 `c61c40ae0bf9d8b3747c0e49ebd67142f2eb560e`；分支 `codex/portal-bee-static-build`。阶段为 DEVELOPMENT；用户明确要求从公司代码仓库构建，提供公司 GitLab URL、已登录 BEE 和三份模板。复用 software-delivery-control 1.6.4；本轮只完成公司构建准备及获授权的构建，不部署、不发通知邮件、不改 Core。

## 实际入口与来源

- 公司仓库：`https://source.example.invalid/rsc-1zu/ops-portal.git`。初始为空，现已同步功能分支；首轮构建源码 `8110362e0df61f94bf2f717cf07bf83e847a70bb`，GitHub 同 SHA。
- BEE：项目 `rsc-1zu`、应用 `ops-portal`、类型 react；已执行 #1 / ID `1341470`。已登记端口 8080、健康路径 `/customize_health`，这些不是已验证运行能力。
- 用户提供的前端静态 VM 模板是主要参考；Java/Maven/Spring 模板不适用。模板中的邮件、项目名、npm、master/dev、业务 Logo 均不照搬。
- 根目录 `Jenkinsfile` 从公司 SCM checkout 开始，执行依赖安装、类型检查、前端测试、Vite 构建、tar.gz 和摘要归档。所有运行验证应在公司节点执行，不以本地生产构建替代。

## 配置与边界

Node 24 和 pnpm 11.19.0 沿用现有工具链及 packageManager 声明。首轮公司节点 `slave-node214` 预检只找到 `/service/software/node_10/bin/node`，随后 `command -v pnpm` 返回 1；当前 PATH 无 pnpm，未执行 node --version，因此不能从目录名伪报实测版本。Node 24 的可用位置尚未核验。预检失败后停止，不自动安装、不猜节点工具路径或替换版本。依赖源沿用公司节点批准配置，保留 pnpm-lock.yaml，执行 frozen-lockfile，不删除锁文件或改变依赖。

构建输出为 `dist/bee/<BUILD_NUMBER>-<GIT_COMMIT>/ops-portal.tar.gz`，包内保留 `dist/`，真实 gzip 压缩；同时归档 SHA256、公司模板校验使用的 MD5、源码 SHA、工具版本和锁文件摘要。归档只在本次成功构建后进行，不归档旧构建目录。流水线默认关闭两项 Core 回执功能开关；启用必须与目标 Core 的回执配置统一。

2026-11-17 用户补充要求提供 Jenkinsfile 和 Dockerfile：新增静态运行 Dockerfile、deploy/nginx.conf、.dockerignore。Jenkins 额外输出 `ops-portal-container-context.tar.gz`，包含这三份配置与本次 frontend/dist，追加 SHA256 和配置摘要。Docker 基础镜像由公司通过 NGINX_IMAGE 指定，不凭空填写镜像仓库。运行配置为非 root 101:101、8080、SPA 回退及 `/customize_health`；公司入口负责 HTTPS/API 路由，静态容器不包含 Core 或鉴权服务。此增量只交付配置，不触发新构建/镜像推送/部署，不以本地构建替代公司验证。

前端仍通过同源 `/api/core/v1` 访问 Core。Vite 代理仅开发时使用，正式静态包不包含本地合成服务。实际静态承载、SPA 回退、HTTPS、Core 路由、域名和健康路径需要公司运行配置，当前尚未核验。此次流水线只构建并归档，不启动 Vite 开发服务、不上传 SFTP、不请求 BEE ci_validate、不创建版本或触发发布。模板中的 SFTP/校验阶段需先确认 Portal 实际 VM 发布方式和构建产物接收规则，再单独接入。

## 2026-11-17 历史验收状态

| ID | 必须结果 | 当前状态 |
| --- | --- | --- |
| A1 | 公司仓库有固定源码与根 Jenkinsfile，GitHub/GitLab SHA 可追溯 | PASS：两个远端已回读首轮源码 SHA；短期项目 Token 仅授予 write_repository，通过本机凭据管理器保存，不进入源码 |
| A2 | BEE 识别该分支，节点版本/安装/类型检查/既有前端测试实际执行 | FAIL_ENVIRONMENT：分支识别与 checkout 成功；工具链预检失败。安装、TypeScript、前端测试均 SKIPPED，不能继承历史 195 项通过 |
| A3 | 公司 Vite 构建、包结构、源码 SHA 和摘要归档成功 | NOT_RUN：因 A2 失败跳过，未生成公司静态包或 SHA256 |
| A4 | 无发布、无真实身份/凭据或业务数据进入静态包 | 流水线完整差异检查、3 段 Shell 的 bash -n、变更文件 Secret 模式检查通过；公司产物待实测 |
| A5 | Jenkins 与 Dockerfile 配套，容器上下文可追溯，原 VM 包结构兼容 | 配置已实现；合成归档验证为 MOCK_ONLY。公司镜像构建、nginx -t 与运行验证 NOT_RUN，NGINX_IMAGE 待公司配置 |

AGENT_MODE=SINGLE_AGENT：当前是一个紧耦合的流水线接入，没有两个可独立实施且契约完整的开发任务。G1 复用公司模板；G2 保留依赖/API；G3 凭据与权限边界；G4 公司测试与构建；G5 产物绑定；G6 无 UI/运营流程变更，不适用视觉测试。

初始 BEE 分支规则仅匹配 `master`，首次扫描 SUCCESS 但未生成构建分支。用户授权提交修改工单后，恢复浏览器时读回规则已为 `master|codex/portal-bee-static-build`，未重复提交。再次扫描识别分支；点击构建后产生 #1 / `1341470`，checkout 通过，工具链预检失败。原始脱敏日志在 `D:/AI_DEV/artifacts/ops-portal/bee-build-20261117/bee-build-1341470.log`。

LOCAL_BUILD=NOT_RUN_BY_USER_REQUEST；COMPANY_BUILD=FAILED_ENVIRONMENT；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN。语法或静态检查不能替代 Jenkins 实际通过。新分支尚不合并 main，现有预览不修改。下一步：核对公司批准的 Node 24 / pnpm 11.19.0 工具链或节点配置，再执行 BEE 构建。浏览器任务由用户结束，后续页面检查尚未执行。

DOCS_NO_CHANGE：API_CONTRACT、DATABASE，无 API 或数据库变化；README、DEVELOPMENT、ARCHITECTURE、CHANGELOG 更新构建准备事实。中央架构未变，不新增 ADR。
