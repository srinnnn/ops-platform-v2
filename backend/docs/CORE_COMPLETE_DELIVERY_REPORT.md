---
document_id: OPS-CORE-COMPLETE-DELIVERY-REPORT
title: "Core 综合交付当前状态与历史记录"
version: V1.1-M8-STATUS
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# OPS_CORE_COMPLETE_DELIVERY_V1 当前状态

本次为 OPS_CORE_PR16_M8_SECOND_REVIEW_V1 状态整改。以下当前事实绑定本轮实际读取的 main `b182037186d702e1d18daaa96475f190dd16b096`、GitHub PR 状态及本地祖先核验，不沿用初始并行阶段的未整合描述。PR 合并、代码本地验证、真实接入和发布分别登记。M8 综合验收仍 **BLOCKED**，不代表完整 Core 交付完成。

| 字段 | 当前事实 |
|---|---|
| CORE_BASELINE_SHA / CURRENT_MAIN_SHA | `b182037186d702e1d18daaa96475f190dd16b096`（本轮实际同步基线） |
| PR8_TO_PR15_STATUS | MERGED，逐项见下表；全部head/merge已在此main祖先链 |
| PR16_STATUS | OPEN / DRAFT / UNMERGED；原受审head `fbce30da064e8796e697ebc50246afc1ecbe7076`，新固定SHA见Git及本轮外部交付记录 |
| M8_COMPREHENSIVE_ACCEPTANCE | BLOCKED |
| LOGGING_STATUS | PR8/M1实现已合并；本地JSON/轮替/请求ID回归，真实ELK采集NOT_RUN |
| BRAND_AND_REQUEST_ID_STATUS | PR9品牌/服务端request_id已合并；后续自动化UNKNOWN request_id修复也在main |
| UAC_DNS_STATUS / UAC_TLS_STATUS / UAC_DISCOVERY_STATUS / UAC_LOGIN_STATUS | NOT_RUN；PR10仅离线，当前公开execute仍拒绝真实通信，BEE注册/IT契约待办 |
| MYSQL_INTEGRATION_STATUS / POSTGRESQL_INTEGRATION_STATUS | NOT_RUN；PR11/12仅离线准入，不证明真实驱动/迁移/并发/TLS验收 |
| SINGLE_NODE_TEST_STATUS | 本轮统一固定源码本地回归由外部报告绑定；公司环境NOT_RUN |
| TWO_REPLICA_TEST_STATUS / SESSION_CROSS_NODE_STATUS / CURSOR_CROSS_NODE_STATUS / IDEMPOTENCY_CROSS_NODE_STATUS | M5已合并，本机两独立进程+共享SQLite合成；真实数据库/公司LB双节点NOT_RUN |
| REAL_TWO_NODE_STATUS / FAILOVER_STATUS | 真实公司环境NOT_RUN；不把测试LB或SQLite故障夹具当生产HA |
| SHARED_FILE_STORAGE_STATUS | M6已合并，两App/独立pool/共享临时目录组件；NAS NOT_RUN，不是双OS进程文件链路证明 |
| SUPER_ADMIN_STATUS / CROSS_BRAND_ISOLATION_STATUS | 原权限边界及本地回归保留；公司身份/真实环境NOT_RUN |
| BRAND_DELEGATE_STATUS / MODULE_DELEGATE_STATUS | 新读取范围未批准/未实现，现有管理GET继续fail-closed |
| M7_CONTRACT_STATUS / M7_IMPLEMENTATION / M7_PERMISSION_OWNER_APPROVAL | CONTRACT_DRAFT / NOT_IMPLEMENTED / PENDING；PR15仅合并提案与拒绝回归 |
| DELEGATED_PERMISSION_APPROVAL | BLOCKED，不因PR15合并填写PASS |
| ELK_INGESTION_STATUS | NOT_RUN；实际挂载/采集/保留验证独立待验 |
| PORTAL_HTTPS_COMPATIBILITY | NOT_RUN；不修改Portal，不以静态API或本地HTTP替代HTTPS消费者验收 |
| PYTHON_CHECKER_TEST / GO_TEST / GO_VET / GO_MOD_VERIFY / WINDOWS_BUILD | 本轮最终SHA干净archive新执行结果及跳过原因见外部交付记录，不复用旧报告计数 |
| OPENAPI_STATUS / FROZEN_ENVELOPE_STATUS | 本轮临时生成后与提交及内嵌结构逐字节核验，不覆盖仓库冻结文件 |
| REDIS_DEPENDENCY | NONE |
| RELEASE_CANDIDATE / PRODUCTION_DEPLOYED / LIVE / RELEASE | NOT_CREATED / NOT_RUN / NOT_RUN / NOT_AUTHORIZED |

## 已合并批次（代码与文档范围）

| PR | 合并内容与边界 | 状态 | 实际merge SHA |
|---|---|---|---|
| [#8](https://github.com/srinnnn/ops-core/pull/8) | M1 JSON日志及PR9请求ID适配 | MERGED | `c0103f1126de7d90bb4d8aa241ae12d32e9a4eda` |
| [#9](https://github.com/srinnnn/ops-core/pull/9) | 品牌主数据/0003/服务端request_id | MERGED | `cb493863fee9ae121e2da798064ad2b90a688800` |
| [#10](https://github.com/srinnnn/ops-core/pull/10) | M2 UAC离线预检（真实网络关闭） | MERGED | `0d04bd28de8fad1a2c946b0adb46751489c7f3e9` |
| [#11](https://github.com/srinnnn/ops-core/pull/11) | M3 MySQL离线准入 | MERGED | `c617437a9ac46999c22808a5e3e851274a6113a1` |
| [#12](https://github.com/srinnnn/ops-core/pull/12) | M4 PostgreSQL离线准入 | MERGED | `1301e230207cfa8937e6c2d9bc3a00f1b702aad8` |
| [#13](https://github.com/srinnnn/ops-core/pull/13) | M5本机双进程SQLite测试 | MERGED | `f638454d6060372a6db0f2976971262b53739815` |
| [#14](https://github.com/srinnnn/ops-core/pull/14) | M6双App共享本地文件测试 | MERGED | `f72e16a098cbe7bc1266b47f553f60e716c36ec3` |
| [#15](https://github.com/srinnnn/ops-core/pull/15) | M7权限提案与当前拒绝回归 | MERGED | `b182037186d702e1d18daaa96475f190dd16b096` |

PR8–15的合并/固定SHA审核只认可各批限定范围。M7候选动作、scope、停用历史可见性、有效期、撤权及Cursor并发语义仍需正式批准后另开实现批次。PR16仍待第二轮审核；即使以后合并，也只是检查工具/验收矩阵进入main，不是公司综合验收或Release授权。

## M8证据与尚未解除的门禁

工具 `scripts/check_delivery_evidence.py` 核对M1–M7报告/原始证据SHA256、来源与本地Git祖先关系；结构/哈希正确不证明证据真实性，也不验证外部系统，不代签审查或权限批准。当前批次旧回执保留其原SHA/命令/环境，仅用于本地证据绑定演练；本轮Python14项及整合Go回归必须另在新固定SHA上执行，不把旧回执改名冒充新版实测。原checker及P2安全代码/14项测试保持原字节。

UAC、MySQL、PostgreSQL、NAS、ELK、Portal HTTPS、真实双节点全部NOT_RUN；新委托权限批准BLOCKED。尚缺批准资源/IT注册、真实环境运行与独立验收证据、委托scope批准及PR16最终审核。因此M8_COMPREHENSIVE_ACCEPTANCE=BLOCKED；本轮工具本地验证通过也不改为PASS。完整准入、验收语义和恢复边界见[COMPREHENSIVE_ACCEPTANCE](COMPREHENSIVE_ACCEPTANCE_V1.md)。

## 历史基线记录（不代表当前main或状态）

| 历史批次 | 当时基线与事实 |
|---|---|
| PR7与初始M0/M1、M8并行准备 | `c7b66613a6e4f736c87604bcbadbf480c7bff0c7`，当时PR8及M2–M7尚未整合，非当前事实 |
| M1适配PR9时读取的main | `cb493863fee9ae121e2da798064ad2b90a688800`，仅当时M0/M1增量记录 |
| 第一轮PR16输出安全整改 | `c617437a9ac46999c22808a5e3e851274a6113a1`，当时合入MySQL工具并修复P2，非当前main |

初始M1和M8原报告保留在原Git提交及本轮外部历史快照中；未重写旧源码/回执/测试记录。以下P2记录保留原动作及当时14项结果，仅作历史；本轮结果另行固定SHA取证。

## 2026-11-10 · P2 输出安全整改记录（历史）

本轮合入main `c617437a9ac46999c22808a5e3e851274a6113a1`，保留MySQL离线工具与本分支证据SHA256/祖先校验。P2复现：旧输出入口会覆盖合成临时哨兵文件；现要求显式 `--report-dir`，目录必须已存在并与仓库、证据根及manifest目录分离，不允许交叠、路径穿越、符号链接或Windows junction（含祖先）。`--output`仅接受该目录下单个全新 `.json` 文件，可传文件名或目录内绝对路径。默认不覆盖，不提供覆盖开关。先写同目录自有临时文件并flush/fsync，再以硬链接原子、不替换地发布；文件系统不支持时安全失败，不降级覆盖。仅清理自己临时文件，不删除既有证据。使用者须保证报告父目录稳定并受信任，不承诺抵御可并发替换本机目录的攻击者。

调用：`python -B -X utf8 scripts/check_delivery_evidence.py --manifest <manifest.json> --evidence-root <证据根> --repo <源码根> --expected-source <SHA> --report-dir <已存在的专用报告目录> --output <新报告.json>`。旧调用必须补报告目录。写入正常BLOCKED报告仍退出3；已有目标、非法输出或写入失败退出2，不能将工具执行成功当综合验收PASS。新增输出/覆盖/目录边界/链接元数据/写故障/目标竞争测试后本地14项Python测试通过；真实Windows junction未实测。固定SHA Go/vet/verify/Windows与生成器字节对照以本轮外部记录为准。综合验收仍BLOCKED，真实外部集成NOT_RUN，不合并、创建RC或部署。


NEXT_ACTION：停止等待ChatGPT对本轮新固定SHA和原Draft PR16第二轮独立审核；不合并、不创建RC、不部署或LIVE。
