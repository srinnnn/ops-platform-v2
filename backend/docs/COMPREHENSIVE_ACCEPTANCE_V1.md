---
document_id: OPS_CORE_COMPLETE_DELIVERY_V1_M8
title: "M8 综合验收准备与证据约束"
version: V1.1
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# M8 综合验收准备与当前门禁

CURRENT_SYNC_BASE_SHA=`b182037186d702e1d18daaa96475f190dd16b096`；BRANCH=feature/ops-core-comprehensive-acceptance-v1；OLD_PR16_HEAD=`fbce30da064e8796e697ebc50246afc1ecbe7076`。中央main `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 仍DEVELOPMENT/GRANTED、RELEASE未授权。当前PR8–15均已合并且head/merge位于此main祖先链，PR16自身仍OPEN/DRAFT/UNMERGED。逐PR实读SHA和范围见[当前总控报告](CORE_COMPLETE_DELIVERY_REPORT.md)。PR9品牌/请求ID及后续自动化UNKNOWN request_id修复也已进入main。

M7仅权限提案和拒绝回归合并，CONTRACT_DRAFT、IMPLEMENTATION=NOT_IMPLEMENTED、PERMISSION_OWNER_APPROVAL=PENDING；不将其合并解释为DELEGATED_PERMISSION_APPROVAL=PASS。新动作/scope/历史/有效期/撤权/Cursor并发语义仍需正式确认，现有超管边界不变。

M8_COMPREHENSIVE_ACCEPTANCE=BLOCKED：真实UAC、MySQL、PostgreSQL、NAS、ELK、Portal HTTPS、真实双节点均NOT_RUN，新委托权限批准BLOCKED，PR16仍待独立审核。UAC待BEE注册/IT契约，用户暂缓真实数据库及NAS；本机两进程SQLite和双App文件夹具不能替代真实验收。延期不是PASS，也不取消最终门禁。

历史：INITIAL_M8_BASE_SHA=`c7b66613a6e4f736c87604bcbadbf480c7bff0c7`；第一轮P2同步main=`c617437a9ac46999c22808a5e3e851274a6113a1`。初始M8时PR8和M2–M7未整合，此事实仅按历史阶段解释，现已被上述合并状态取代。原报告和证据保留在Git与外部历史快照，不将旧208/14项结果作为本轮实测。

本轮任务OPS_CORE_PR16_M8_SECOND_REVIEW_V1只改文档并保留历史合入主干，原checker、P2输出保护和14项Python测试原字节不变；从新固定SHA干净archive重新执行Python14项、Go全量/vet/mod verify/Windows构建和OpenAPI/冻结Envelope核验。使用实际已合并M1–M7源SHA、原历史本地回执、已存在独立审核引用与真实本地Git祖先运行checker，七项真实外部NOT_RUN及DELEGATED_PERMISSION_APPROVAL=BLOCKED必须继续阻断。旧回执仅作绑定输入，不冒充新SHA整合测试或真实接入；具体结果、哈希及远端回读由本轮外部交付记录绑定。

## 初始准备与当前沿用规则

初始批次Skill1.6.3完整实读，固定MANIFEST f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59、refs23/24/25/原validator哈希与原校验PASS，当前批独立完整162项159PASS/3主机symlinkSKIP，receipt与原始日志保存在对应M8外部目录。DEVELOPMENT/GRANTED仅Core；不授权Release/RC/生产部署/LIVE。本轮另重新校验固定MANIFEST/所有文件/原validator；完整Skill suite依同会话未变包与环境分析复用原记录并明确未重跑。

REUSE=已有Skill验收接口与固定SHA/原始证据策略，原Core回归/OpenAPI/Envelope；EXTEND=本任务M1–M7来源、报告hash、原始输出hash、审查/合并及候选源码祖先绑定检查。新增scripts/check_delivery_evidence.py是标准库开发工具，不是新的Python业务后端或治理平台，无外部调用/部署/自动测试/自动合并。报告字段不能证明其声称真实测试的事实，工具明确只验结构/字节/祖先。

| ID | Gate | 本准备批必须验收 |
|---|---|---|
| A1 | G1 | 当前Skill、实际main、并行排期及独立前置/延期范围核对 |
| A2 | G2 | M1–M7集合准确、独立source及最终候选source一致性；报告与原始证据hash绑定 |
| A3 | G3 | 路径越界/link/junction/不匹配拒绝，错误不回显文件/秘密，不执行网络/集成/变更Git |
| A4 | G4 | 14项标准库单测（含绑定/延期/祖先及P2路径、覆盖、link/junction元数据、fsync失败和并发发布）及当前整合Core回归 |
| A5 | G5 | 固定源码干净构建/vet/modverify/OpenAPI和冻结字节；公司综合运行NOT_RUN |
| A6 | G6 | 状态逐项列明，可审查资料不等于最终公司/生产可用；不重复要求真实输入或扩大授权 |

## 证据检查入口

`python -B -X utf8 scripts/check_delivery_evidence.py --manifest <受审清单.json> --evidence-root <证据目录> --repo <本地候选仓库> --expected-source <独立读取的40位候选SHA> --report-dir <专用报告目录> --output <新报告.json>`。

工具仅读取本地文件和git merge-base；不fetch/checkout/merge，不执行任何集成。退出0=绑定齐全且ELIGIBLE_FOR_INDEPENDENT_REVIEW；退出3=清单有效但有未合并/未审核/来源不在候选/测试未通过/真实集成延期；退出2=清单、source、hash或文件结构无效。任何状态均RELEASE/PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED，LIVE=NOT_RUN。

清单字段：task_id=OPS_CORE_COMPLETE_DELIVERY_V1、source_commit（必须匹配expected-source）、batches（准确M1至M7各一项）、external。每个batch含batch、40位source_commit、report（证据根相对路径）、report_sha256、merge_status、review_status、evidence=[{path,sha256}]。报告含同source_commit、go_test/go_vet/go_mod_verify/windows_build/openapi/frozen_envelope及commands数组（非空command/exit_code=0）；报告hash和原始输出hash不是真实性证明，审核者仍须读内容、命令/时间及环境。

external准确包含UAC_LOGIN、MYSQL、POSTGRESQL、REAL_TWO_NODE、NAS、ELK、PORTAL_HTTPS、DELEGATED_PERMISSION_APPROVAL，各status=PASS/FAIL/NOT_RUN/BLOCKED；PASS还须environment=REAL_TARGET、同候选source_commit、path、sha256。不得以本机双进程SQLite填REAL_TWO_NODE=PASS，不将设计文档当新权限批准。真实证据本身需项目负责人和ChatGPT独立审阅；工具不代签。M1等review_status的PASS来自实际固定SHA审核意见，不能通过自己填写字段制造审核事实。

本地测试：`python -B -X utf8 -m unittest discover -s scripts -p test_check_delivery_evidence.py -v`。合成全绿仅测试检查器行为，报告scope明确NOT_EVIDENCE_TRUTH，不作为真实外部PASS或生产批准。无前端改动/新公共API/模型迁移/依赖；API/DB文档DOCS_NO_CHANGE。

## 最终综合验收矩阵（真实公司环境未执行）

| 领域 | 已合并实现与后续真实来源 | 当前最终验收 |
|---|---|---|
| 启动/健康/配置/Envelope/请求ID/退出 | 当前main已含M1及PR9/后续修复；本轮统一固定SHA本地回归另取证 | 公司环境NOT_RUN，本地结果见本轮记录 |
| UAC Discovery/Login/Callback/Refresh/Logout/撤销 | M2离线工具已合并；真实接入需IT注册 | NOT_RUN，用户暂缓 |
| MySQL与PostgreSQL迁移/约束/事务/UNKNOWN | M3/M4离线工具已合并；后续分别真实实例 | NOT_RUN，用户暂缓 |
| Session/Cursor/幂等/审计/revision/故障切换 | M5当前仅本机两进程SQLite | LOCAL_SYNTHETIC_ONLY，真实环境NOT_RUN |
| 文件授权/hash/大小/恢复/共享目录 | M6本机夹具+未来公司NAS | NAS NOT_RUN，用户暂缓 |
| 超管/委托/品牌及P1–P4范围 | M7提案/拒绝回归已合并；新权限待批且未实现 | CONTRACT_DRAFT / NOT_IMPLEMENTED / PENDING |
| JSON/轮替/采集/进程隔离 | M1+公司ELK | 实际采集NOT_RUN |
| Portal HTTPS消费者 | 独立消费者验收，不改Portal | NOT_RUN |

本轮AGENT_MODE=SINGLE_AGENT，紧耦合基线/状态文档整改；初始并行批次的MULTI_AGENT隔离工作树记录仅作历史。当前分支保留历史合入已含PR8–15的main；原回执用于来源绑定，本轮整合测试在新固定SHA独立重跑，不加总旧分支PASS当综合验收。GIT_AUTOMATION_MODE=COMMIT_PUSH，逐文件stage/diff/敏感扫描、指定代理push/readback、独立DraftPR；无CURRENT更新/资源清理。DONE_WHEN=本准备批工具、测试和可审资料交付，M8整体完成另需全部前置与公司验收。NEXT_ACTION=等待独立审核和各批批准后的实际综合验收。

## 2026-11-10 · PR #16 输出安全整改（历史）

本轮合入main `c617437a9ac46999c22808a5e3e851274a6113a1`，保留MySQL离线工具与本分支证据SHA256/祖先校验。P2复现：旧输出入口会覆盖合成临时哨兵文件；现要求显式 `--report-dir`，目录必须已存在并与仓库、证据根及manifest目录分离，不允许交叠、路径穿越、符号链接或Windows junction（含祖先）。`--output`仅接受该目录下单个全新 `.json` 文件，可传文件名或目录内绝对路径。默认不覆盖，不提供覆盖开关。先写同目录自有临时文件并flush/fsync，再以硬链接原子、不替换地发布；文件系统不支持时安全失败，不降级覆盖。仅清理自己临时文件，不删除既有证据。使用者须保证报告父目录稳定并受信任，不承诺抵御可并发替换本机目录的攻击者。

调用：`python -B -X utf8 scripts/check_delivery_evidence.py --manifest <manifest.json> --evidence-root <证据根> --repo <源码根> --expected-source <SHA> --report-dir <已存在的专用报告目录> --output <新报告.json>`。旧调用必须补报告目录。写入正常BLOCKED报告仍退出3；已有目标、非法输出或写入失败退出2，不能将工具执行成功当综合验收PASS。新增输出/覆盖/目录边界/链接元数据/写故障/目标竞争测试后本地14项Python测试通过；真实Windows junction未实测。固定SHA Go/vet/verify/Windows与生成器字节对照以本轮外部记录为准。综合验收仍BLOCKED，真实外部集成NOT_RUN，不合并、创建RC或部署。
