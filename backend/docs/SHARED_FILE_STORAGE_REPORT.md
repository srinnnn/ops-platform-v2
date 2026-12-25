---
document_id: OPS-CORE-M6-REPORT
title: "共享文件组件验证"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020；管理读取契约V1.1"
---

# OPS_CORE_SHARED_FILE_STORAGE_V1

## 当前第二轮同步基线

CURRENT_SYNC_BASE_SHA=`f638454d6060372a6db0f2976971262b53739815`；OLD_PR14_HEAD=`42acec109252fb367896e06c85ebd2453e4ca518`。任务 OPS_CORE_PR14_M6_SECOND_REVIEW_V1 仅保留历史合入主干、处理三份共享文档冲突并更新本报告。主干已包含品牌/0003、request_id/日志、UAC、两个数据库离线工具及已修复 BRAND_CREATED 断言的 M5。M6 测试本体与旧 HEAD 原字节一致；生产品牌/文件/权限/数据库实现均以 main 原字节保留。

本轮固定最终 SHA 后，从干净 Git archive 新跑 M6 四项、全量 Go 回归、vet、mod verify、Windows 构建及临时 OpenAPI/冻结 Envelope 比较，结果、原始输出、产物 SHA256 与远端回读由本轮外部记录绑定；下文201及旧PR说明212等均仅为历史，不能代替新 SHA 证据。Skill 本轮清单身份/全部文件及原 validator 重新校验；完整 Skill suite 依据同会话未变包/环境分析复用原证据并明确未重跑。当前修复为 SINGLE_AGENT，下面并行分工仅指初始批次。

M6 仍是两个 App/独立连接池的本地组件，不是两个 OS 进程文件共享、NAS、物理双挂载或生产 HA；主干 M5 的两进程 SQLite 测试不提升该声明。真实 NAS/外部集成 NOT_RUN，不新增 provider/GC，不自动删除未索引本体或历史证据，production local adapter 禁令保持。保持原 Draft PR，推送并远端回读后停止等待独立复审，不创建 RC、不合并、不部署。

## 初始 M6 记录（历史）

INITIAL_M6_BASE_SHA= `c7b66613a6e4f736c87604bcbadbf480c7bff0c7` ；BRANCH=feature/ops-core-shared-file-storage-v1。中心main `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` 实读，DEVELOPMENT/GRANTED，RELEASE NOT_GRANTED。用户后续明确NAS可暂不测试；本批只做临时共享目录+SQLite组件验证，不接NAS，不批准协议/挂载/账号，不放宽production本地适配器禁令。

Skill1.6.3本批固定MANIFEST f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59、原validator及必需reference哈希PASS；当前完整suite162项159PASS/3主机symlink SKIP。总控并行分工root统筹，本agent独占M6/M7独立工作树，最终Git与固定SHA验证由root统一执行。

REUSE=files.go上传、元数据、版本、哈希、授权下载、业务审计及现有事务/幂等；EXTEND=shared_file_storage_test.go两个App/独立连接池/相同临时目录与SQLite WAL的组件测试；NEW_PRODUCTION_CODE=NONE。不重复开发文件API或声称已经实现NAS适配。

| 缺口 | 本批动作 | 真实环境状态 |
|---|---|---|
| Node1上传后Node2下载 | 两App独立pool，同一临时目录、真实原文件Handler | 合成组件，非两进程/NAS |
| 下载撤权、品牌隔离 | Node1撤销模块成员，Node2旧授权拒绝；跨品牌404 | 公司身份NOT_RUN |
| SHA256/大小 | Node1篡改临时内容，Node2拒绝；上传限额413 | NAS完整性NOT_RUN |
| 并发同键上传 | 两App并发同幂等键，相同file_id/一条元数据/一份本体 | SQLite immediate写串行，不证明MySQL/PG |
| 元数据持久化失败 | 故障注入回滚，恢复后原键可提交；保留未索引本体和无关证据 | 既有DB/文件非原子边界，GC未实现且未授权 |
| NAS协议与挂载 | 不猜SMB/NFS/HTTP，不增加虚假provider | PENDING |
| shared_storage_id | 仅配置标识，不能证明相同物理挂载 | NOT_VERIFIED |
| 删除/回收/断点上传 | 当前整文件有界上传；失败可重新请求，未索引体不自动删；断点续传未实现 | 契约/保留策略待确认 |

USER_ENTRY=既有/api/core/v1/files；CALL_CHAIN=原认证→品牌/应用/操作授权→幂等事务→本体→元数据与审计→另一App重新授权/读取/hash。SOURCE_OF_TRUTH=Core元数据与受控storage_key文件，不是NAS目录列表。

| 验收 | Gate | 本批可观察结果 |
|---|---|---|
| A1 | G1 | 基线/Skill/阶段与授权实读，复用原文件链路 |
| A2 | G2 | 文件ID、版本、权限、API和模型不变，未知NAS契约明确 |
| A3 | G3 | 跨品牌、撤权及production local adapter拒绝 |
| A4 | G4 | 四个共享文件组件测试、原回归，故障与并发不删证据 |
| A5 | G5 | 固定SHA本地Go验证/构建由root记录；真实NAS NOT_RUN |
| A6 | G6 | 操作边界/恢复/保留策略准确，无自动GC/额外业务步骤 |

测试入口：go test -count=1 -run TestSharedFile -v ./internal/core；实际命令/输出在本批artifact外部记录。只使用临时目录，数据库入口清空，禁止真实资源连接；没有依据不填写PASS。生产适配/协议、权限、容量、账号引用、双挂载一致性仍需实际材料。README/DEVELOPMENT/CHANGELOG同步；API_CONTRACT/DATABASE/ARCHITECTURE DOCS_NO_CHANGE（生产代码/模型/API未变）。

SHARED_FILE_STORAGE_STATUS=NOT_RUN_REAL_NAS；LOCAL_SHARED_COMPONENT=按实际测试证据；TWO_PROCESS_TEST=不属于M6本组件测试；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；LIVE=NOT_RUN。无CURRENT更新/历史清理。DONE_WHEN=组件回归与文档提交DraftPR，等待独立审核；真实NAS延期不伪装通过。


## 初始批次工作源码实际验证（历史）

201 PASS（含子测试）/5 SKIP/0 FAIL；go vet ./... PASS。Go1.27.3 Windows/amd64、CGO0、GOTOOLCHAIN=local、GOPROXY=off、GOFLAGS=-mod=readonly；两真实数据库配置入口清空。四个真实引擎入口与仅子进程helper跳过。新增共享文件四项均PASS；两个App不是两个进程或NAS证据。原始targeted.log、full-working.log、vet.log和agent-results.json保存在独立批次artifact；最终固定SHA复验及Git交付由root绑定。
