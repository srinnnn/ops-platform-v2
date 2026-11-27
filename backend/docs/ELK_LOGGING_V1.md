---
document_id: OPS-CORE-ELK-LOGGING-V1
title: "M0 基线与 M1 日志开发验收"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人及运维日志负责人待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# OPS_CORE_COMPLETE_DELIVERY_V1 / M0–M1

唯一当前批次目标卡；后续每批独立分支、验证及 PR，不能将本卡通过视为 M2–M8 完成。

CURRENT_PROJECT_STAGE=DEVELOPMENT；development_authorization=GRANTED；RELEASE=NOT_GRANTED。本任务附件第一、五、十三节授权 Core 日志限定开发、临时目录测试、构建、功能分支 commit/push 与 Draft PR；不授予真实 ELK、UAC、数据库、NAS、生产、cleanup-auth 或 RC。M1 完成后停止独立审核，不自动进入下一批。

PRIMARY_REPOSITORY=srinnnn/ops-core；BRANCH=feature/ops-core-elk-logging-v1；CORE_BASELINE_SHA=c7b66613a6e4f736c87604bcbadbf480c7bff0c7（实际远端 main）；PR7_HEAD=0d094e5de546c6c501c0f19bf6a8088161040f6a。开始工作区干净、单一 worktree，保留原分支历史；PR7 已 MERGED，第二轮固定 HEAD COMMENTED 明确原 P1 关闭、无新增 P0/P1，不冒称 GitHub APPROVED。该 SHA 无 GitHub status/workflow 记录，不称 CI PASS。

CENTRAL_MAIN=36c12d5067af2f6288642bb99a25ab9dc4f5daf9；实际读取全局 AGENTS、Index、架构与安全/数据库/SSO/审计/文件规范、ADR019/020、管理读取 V1.1 及剩余门禁。未改变的公共规范沿同固定 blob 复核；中央/Portal 只读。Skill1.6.3 本批重新完整读取，MANIFEST f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59 实际匹配，references23/24/25和原validator哈希匹配；原validator81文件PASS，完整162项159PASS/3主机symlink限制SKIP/0FAIL，原始结果保存在外部证据目录。

REUSE=net/http、原 Config、固定错误 Envelope、GORM silent、已锁定 x/sys/windows OS文件锁；EXTEND=CLI生命周期与请求完成状态的安全事件日志；NEW_CODE_REQUIRED=此前无分级JSON文件/轮替/目录独占，新增 internal/logging，不新增日志框架/依赖版本/Redis。差距见 [LOGGING_GAP_MATRIX](LOGGING_GAP_MATRIX.md)。

USER_ENTRY=cmd/core serve；CALL_CHAIN=LoadConfig→日志配置验证→独占目录锁/日志文件→原 OpenDB/NewApp→日志包装原 Handler→HTTP结果→受控日志事件；SOURCE_OF_TRUTH=应用文件日志独立运营状态，数据库业务审计不变。日志失败不篡改已提交 HTTP 结果，触发HTTP宽限停止（底层OS文件I/O阻塞需平台处置）并以固定码 stderr 报告；不把日志写失败转为可重试业务失败。

AGENT_MODE=MULTI_AGENT，Skill要求可隔离的实质开发任务已实际委派：root独占CLI/Core配置/入口测试/目标卡/交付；elk_logger独占internal/logging实现与测试；elk_docs独占运维确认表/差距矩阵。共享契约为Config.Validate(mode)、New、Log(Level,Event,id)、Close，非重写业务。root负责最终集成与固定源码测试，子结果不累加为整体PASS。

| ID | Gate | 必备输入与可观察验收 |
|---|---|---|
| A1 | G1 | 本批Skill实测、PR7合并/main/阶段及Core限定范围实读；先搜索与差距矩阵，M1独立分支 |
| A2 | G2 | 四文件按精确级别路由；每行timestamp/level/project_name、毫秒冒号格式、明确时区；只允许prod/sandbox/uat/sit；无collector字段覆盖；HTTP/冻结Envelope原字节不变 |
| A3 | G3 | prod禁DEBUG；不传原始错误/请求内容/凭据；事件与request_id白名单；目录独占锁与错误路径不泄露；正式缺日志配置拒绝启动 |
| A4 | G4 | 日期/大小/等值边界、重启/并发、双进程隔离与同目录拒绝、写/Sync/权限/轮替故障；原Core全量回归与日志真实Handler链合成验证 |
| A5 | G5 | 固定干净commit、离线锁定Go1.27.3 Windows/amd64构建/hash、vet/modverify、进程回收；Linux交叉编译只证明编译；公司挂载与ELK采集NOT_RUN |
| A6 | G6 | 操作者配置、轮替/失败恢复/无自动删除边界有文档；项目日志策略按用户授权自行选定，真实挂载/采集保持PENDING，不增加重复业务步骤 |

RUNTIME_BUDGET=每行受控小记录、同步写入+Sync、每个等级单活动文件严格小于已配MaxBytes且MaxBytes<1GB；按CPU/磁盘/采集吞吐承诺需实际环境另测，不虚构生产性能。归档无自动删除，容量必须由运维保留/告警策略约束。无UI/Portal修改或真实运营提效基线，业务提效NOT_TESTED；本任务为后端日志组件，不新建页面。

用户后续明确“我们可以根据日志文档自定，他们就是抓取”。项目选定ops-platform/ops-core、Asia/Shanghai、100MiB阈值、event/request_id、同卷唯一归档名与14天外部维护目标，见LOGGING_POLICY_V1.md；正式目录仍/service/logs/app/{env}/{project}/{app}。相同可见目录可由每节点独立物理挂载隔离，不能自行增加node路径或用本地临时盘冒充永久盘。LocalOnly示例仅合成环境；正式生产serve要求日志配置，拒绝LocalOnly，追溯引用可选，不额外要求运维审批或代签；物理挂载和实际ELK采集仍需验证。详见 [运维确认](LOGGING_OPERATIONS_CONFIRMATION.md)。

GIT_AUTOMATION_MODE=COMMIT_PUSH；逐文件stage、完整diff/敏感扫描、127.0.0.1:7897代理push、读回SHA、独立DraftPR。DOCS_NO_CHANGE(API_CONTRACT/DATABASE)=没有HTTP字段/路由/错误Envelope或业务模型/迁移改变，文件日志不替代业务审计；OpenAPI与冻结文件不生成、不覆盖。

DONE_WHEN=M0已核验，M1限定本地实现/测试/文档/固定SHA构建和DraftPR完成；真实ELK与M2–M8保持未完成。RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；LIVE=NOT_RUN。源码/产物/日志保全，无CURRENT更新或历史清理。

NEXT_ACTION=停止等待ChatGPT对M1固定SHA及DraftPR独立审核。

## 历史复审整改 OPS_CORE_REQUEST_ID_FIX_V1

BASE=f7cd0c5fb0ba15ed1192cf3fa46329577182e33b；原分支/PR8继续，开始工作区干净。中央main36c12d5本轮fetch后实读，DEVELOPMENT/GRANTED、RELEASE NOT_GRANTED；Skill1.6.3完整实读、固定MANIFEST及原validator81文件PASS，本轮未重跑Skill行为测试。AUTHORIZATION_EVIDENCE=用户固定SHA独立审核要求修复、补验收并推送新SHA保持Draft。本次只修改Core请求ID/相邻调用/验收和文档，允许隔离本地测试构建及原分支COMMIT_PUSH。

REUSE=原日志Header读取及32位hex生成；EXTEND=请求context和现有组件测试；无新依赖/模块。AGENT_MODE=SINGLE_AGENT，单一紧耦合请求传递修复，不拆独立开发。A1沿既有授权/基线复核；A2补充Header与error.request_id一致且HTTP/冻结Envelope结构不变；A3补充不信任客户端同名Header；A4补充200/401/403/503日志三方关联、不同请求不复用，先失败复现后全量回归；A5固定SHA干净导出/构建/hash、vet/modverify；A6 API/开发说明可直接用一个ID排障，真实运营提效NOT_TESTED。各项属于同一A1-A6，不新增验收事实源。

DOCS_UPDATED=API_CONTRACT/ARCHITECTURE/DEVELOPMENT/CHANGELOG/本目标卡；README/DATABASE无需改动（使用方式和数据结构均未变）。工作源码234 PASS/6 SKIP/0 FAIL、vet/modverify通过；固定SHA最终证据与产物SHA256由本任务外部记录绑定。尚待ChatGPT固定新SHA独立复审，GitHub CI未声称通过，真实接入保持NOT_RUN；LOCAL_BUILD待固定源码构建回读，RELEASE_CANDIDATE=NOT_CREATED、PRODUCTION_DEPLOYED/LIVE=NOT_RUN。NEXT_ACTION=推送后停止等待复审，不进入M2。

## 历史第二轮整改 OPS_CORE_ELK_LOGGING_M1_ROUND2

BASE=76bf0981bb4a0375de00e7145b82c4914d8954e5；MAIN=c617437a9ac46999c22808a5e3e851274a6113a1（本轮fetch）；SYNC_MERGE=28022017d9a7705128322a49da38c7a6bfc81726。九个工作区准入均干净，其他并行分支只读。中央main仍36c12d5，本会话已读规范未变；重新完整读取Skill1.6.3，固定MANIFEST/关键文件/原validator81文件PASS。CURRENT_PROJECT_STAGE=DEVELOPMENT、development_authorization=GRANTED；本轮用户附件明确授权R2/R3/固定验证/原分支push及更新PR8，不授权合并、RC、生产或M2。

REUSE=Config.Validate/LocalOnly、原轮替/锁/请求ID与测试；EXTEND=规范归档目录拒绝校验及最小测试，NEW_MODULE/DEPENDENCY=NONE。AGENT_MODE=SINGLE_AGENT，小范围校验及紧耦合merge/证据，由单一writer执行。原request_id实现及验收不重新设计。A1对应实时身份/同步PR11/完整Diff；A2对应四环境归档/LocalOnly/示例；A3对应穿越与清理别名拒绝、校验失败无目录创建/敏感检查；A4对应request_id与全部日志安全/工程回归；A5对应干净固定SHA源码双平台构建、哈希、原字节与远端核对；A6对应策略/使用/恢复与双方文档保全。适用范围仍为组件修复，无UI/真实运营提效，后者NOT_TESTED。

DOCS_UPDATED=日志策略/环境确认/差距矩阵/本目标卡/开发/CHANGELOG/README/总控当前main字段；API_CONTRACT/ARCHITECTURE/DATABASE无需更新，无接口/模块/表或迁移改变。原配置示例不改，其路径已符合新约束。验收原始日志、固定源码/产物/命令退出码/实际PASS和SKIP原因由本轮外部记录绑定。DONE_WHEN=R2/R3与本轮固定源码验证完成、推送读回及原DraftPR8更新后停止，等待ChatGPT独立复审；不更新CURRENT或清理历史。

## 当前适配 OPS_CORE_PR8_ADAPT_PR9_V1

MAIN_BASE_SHA=cb493863fee9ae121e2da798064ad2b90a688800；OLD_PR8_SHA=51eea9eaeb2bf5c86933af5ab7ef9c7ac3422db6。本轮用户明确PR9是唯一标准，授权原分支安全同步、删除重复ID实现、集成测试、固定源码验证、push并更新原DraftPR8。中心main仍36c12d5且本会话已读文档未变；DEVELOPMENT/GRANTED，RELEASE NOT_GRANTED。Skill1.6.3本轮完整实读、固定MANIFEST及原validator81文件PASS；引用本会话已读未变references/templates，不用历史记忆替代安装包。

REUSE=main的beginRequest/serverRequestID/responseRequestID/响应与审计；EXTEND=实际Core+日志组合验收。删除PR8私有requestIDKey/withRequestID/requestID及error/respond额外request参数；相邻调用恢复main字节，Config只保留M1日志字段与校验。cmd/core日志只读取Core响应Header；内部logging及严格归档路径保持原PR8字节。AGENT_MODE=SINGLE_AGENT，紧耦合同步及接口适配，单writer保证main禁止修改范围不变。没有新依赖或测试生产路由。

A1=实时身份/main/PR9及原分支，merge保留历史；A2=PR9 ID唯一来源、main OpenAPI与冻结字节；A3=伪造及Result.Headers拒绝，敏感/禁止范围核对；A4=全部请求/品牌审计/HA/并发/日志失败组合及原日志回归；A5=固定SHA干净archive、全量测试/vet/modverify、Win/Linux构建/hash、远端回读；A6=当前文档说明唯一机制和失败恢复，无UI/真实运营效率声明。DONE_WHEN=原DraftPR8更新且远端SHA核实后停止，等待ChatGPT独立审核。

DOCS_UPDATED=API/ARCHITECTURE/DEVELOPMENT/CHANGELOG/本目标卡/总控main字段。README与DATABASE无需新增说明（使用方法/品牌模型/0003迁移均沿main不变）；main文档新增部分合并保留。真实ELK/数据库/UAC/NAS/双副本及生产仍NOT_RUN，RELEASE_CANDIDATE=NOT_CREATED；不更新CURRENT、不清理历史、不进入M2。
