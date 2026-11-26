---
document_id: OPS-CORE-CONTRACT-GAP-REMEDIATION-V1
title: "Core 第一批契约缺口整改目标与证据"
version: V1.0
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-09
maintainer: "项目负责人实名待核实"
applications: ops-core
related_adrs: "ADR-019 APPROVED；ADR-006/007/008/010 DRAFT"
---

# OPS_CORE_CONTRACT_GAP_REMEDIATION_V1

本文件是本轮唯一目标卡及验收来源，不替代完整Core目标卡或中央契约批准。

BASE_SHA=0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7；BRANCH=fix/ops-core-contract-gap-v1；REPOSITORY=srinnnn/ops-core。起始工作区干净，原功能分支HEAD=61b3544a9a685bd8693671da47022313d8b6646c，未提交修改为空。从审核源码新建分支，不移动main或改写原历史。

CURRENT_PROJECT_STAGE=DEVELOPMENT；AUTHORIZATION_EVIDENCE=实读文档中心main f8f9f9270d47e39f37822a31e59cf52a28a68cba的DOCUMENT_INDEX、用户本轮整改指令；development_authorization=GRANTED、release_authorization=NOT_GRANTED，未登记撤销/到期。ALLOWED_SCOPE=仅Core代码/合成本地验证/契约提案/文档/Git提交推送及Draft PR。BLOCKERS=新增公开API的实际Owner、Portal消费者及具体契约确认缺失；这只阻断新增路由，不阻断本轮错误修复和提案。

Skill1.6.3完整实读；固定MANIFEST SHA256=f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59，与安装一致；原validator对81文件包校验PASS。中央架构V1.1 APPROVED、ADR-019 APPROVED；公共服务说明与其余ADR草案不冒充冻结契约。Owner实名仍未知。

GIT_AUTOMATION_MODE=COMMIT_PUSH；AUTHORIZED_REPOSITORIES=[ops-core]；PUSH_AUTHORIZATION=YES；AUTO_MERGE/AUTO_RELEASE=NO。仅通过127.0.0.1:7897代理推送新分支并创建Draft PR，回读远端SHA。

USER_ENTRY=既有HTTP管理和认证接口；CALL_CHAIN=可信身份→Auth员工读取→handler/requireAdmin→事务→统一错误响应。SOURCE_OF_TRUTH=Core员工记录与中央契约登记。SIDE_EFFECT_BOUNDARY=Auth初始故障在handler前拒绝，requireAdmin故障在受保护业务变更前拒绝，测试数据库/文件/身份均隔离合成。正常身份、权限、响应结构与管理员范围保持原语义。

REUSE=errors.Is、gorm.ErrRecordNotFound和现有统一503错误处理；EXTEND=两处读取错误分支与定向测试；NEW_CODE_REQUIRED=缺口矩阵与可评审提案，禁止注册新路由。无框架/依赖/模型/迁移/OIDC/Envelope变化。

AGENT_MODE=MULTI_AGENT；主agent负责core.go/测试/其他文档与集成验证，read_contract_matrix负责独占READ_CONTRACT_GAP_MATRIX.md；review_auth_fix只读审查，不计开发人数。分工独立且无共享文件写入；工具任务ID分别/root/read_contract_matrix和/root/review_auth_fix，实际结论由本轮交付记录保存。

| 验收 | 门禁 | 可观察结果 / 最小证据 |
|---|---|---|
| A1 | G1 | 仓库、基线、Skill及中央授权实读通过；目标卡与Git回读 |
| A2 | G2 | 八类读取逐项盘点，A/B提案标草案，新增路由为零；矩阵/OpenAPI比较 |
| A3 | G3 | 员工缺失/停用和真实无权限语义不变，数据库故障503且不泄漏；定向HTTP错误断言 |
| A4 | G4 | 先复现四个故障叶子失败，再定向及全量回归通过；before/after/go-test日志 |
| A5 | G5 | 本轮为局部源码整改，无正式候选或目标部署；不适用部署验收，编译/静态校验另记 |
| A6 | G6 | 无UI/运营流程实现，不适用视觉/提效验收；Portal读取阻塞明确登记，未宣称解除 |

DONE_WHEN=修复现有错误分类、盘点与提案完整、适用本地验证/审查通过，固定SHA推送Draft PR后停止；新增读取实现等待外部确认，不以此宣称完整Core完成。真实数据库并发、迁移、UAC/NAS/数仓/Worker、生产和LIVE不在本轮范围。分页/跨品牌/幂等复用既有管理回归，未实现提案不得声称运行通过；SQLite并发不证明真实引擎。

实际方法：既存Go1.27.3 Windows/amd64、CGO=0；GOTOOLCHAIN=local、GOPROXY=off、GOFLAGS=-mod=readonly、GOENV=off；复用本地Module缓存，不下载。每次测试进程清空OPS_CORE_TEST_MYSQL_CONFIG和OPS_CORE_TEST_POSTGRESQL_CONFIG。定向`go test -count=1 -run 'TestAuthDependencyClassification|TestRequireAdminMissingDisabledAndDependency' -v ./internal/core`，之后`go test -count=1 -json ./...`、`go vet ./...`、`go mod verify`。输出按before.txt、after.txt、go-test.jsonl、go-vet.txt、go-mod-verify.txt保存在本轮本地证据目录；最终固定提交另行干净源码复验并绑定SHA。

工作源码结果：78 PASS（含子测试）、2 SKIP、0 FAIL；两项SKIP仅真实MySQL/PostgreSQL。vet/mod verify通过。OpenAPI临时生成hash=6c08b9e6faa79adb9e88f257924369615f3d0d0f068b65218f32141786b3e3f7，与仓库一致；冻结schema hash=e4bee2a5dde9696b60c252c713927ba462f46feec751744fde1269838504ed5c，与仓库一致。生成器没有覆盖已审核文件。

剩余范围：authorize及其他业务函数的查询错误分类没有被本次两处修复全面审计或修复，不宣称全Core数据库错误统一；本轮不变更它们的业务语义。PUBLIC_READ_IMPLEMENTATION=BLOCKED_EXTERNAL_CONFIRMATION；NEW_READ_ENDPOINTS=NONE；RELEASE_CANDIDATE=NOT_CREATED、PRODUCTION_DEPLOYED/LIVE=NOT_RUN、RELEASE=NOT_AUTHORIZED。未启动独立服务，不遗留本轮服务；不自动清理证据、旧构建或工作树，不更新CURRENT已验入口。最终SOURCE/REMOTE/PR URL与实际编译状态由固定提交外部交付记录绑定，避免自引用提交哈希。

NEXT_ACTION=停止等待ChatGPT对最终SHA与Draft PR独立审核；新读取需Owner/Portal正式确认后另行实施。

补充同根因调用链：mgManage/mgGrant 只对明确 PERMISSION_DENIED/403 进入原委托分支，数据库异常直接传播。新增三个故障注入叶子，修复前分别误报403、继续查询和返回201；修复后503且无Grant持久化，原成功/委托权限由全套回归覆盖。fallback-before.txt保留失败，final-targeted.txt保留修复后结果；最终全套78 PASS（含子测试）/2 SKIP/0 FAIL。
