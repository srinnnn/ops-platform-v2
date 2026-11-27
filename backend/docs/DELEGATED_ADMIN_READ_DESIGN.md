---
document_id: OPS-CORE-M7-REPORT
title: "委托管理读取权限设计"
version: V1.0
status: DRAFT
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人实名待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020；管理读取契约V1.1"
---

# OPS_CORE_DELEGATED_ADMIN_READ_V1

CONTRACT_STATUS=CONTRACT_DRAFT；IMPLEMENTATION=NOT_IMPLEMENTED；IMPLEMENTATION_STATUS=NOT_IMPLEMENTED_NEW_SCOPE；PERMISSION_OWNER_APPROVAL=PENDING。本批不新增权限动作、不注册路由、不修改requireAdmin/authorize。用户要求并行开发不等于批准扩大权限。本设计供同一项目负责人按API Owner/Portal Consumer/权限负责人职责确认。

## 当前第二轮同步基线

CURRENT_SYNC_BASE_SHA=`f72e16a098cbe7bc1266b47f553f60e716c36ec3`；OLD_PR15_HEAD=`cd16db9333e256bef0fd7f6b1b06aca36b8fdf20`。本轮 OPS_CORE_PR15_M7_SECOND_REVIEW_V1 保留全部历史合入 main，处理 README/CHANGELOG/DEVELOPMENT 冲突并更新本提案基线。当前 main 已包含品牌、request_id/日志、UAC、两个数据库离线工具及 M5/M6；这些合并不批准本委托读取提案，不改变三个现有管理 GET 的超管边界。

本轮只有文档变更，原 delegated_admin_boundary_test.go 与旧 HEAD 字节一致；生产路由、动作注册、requireAdmin/authorize、API_CONTRACT、模型/迁移及依赖与当前 main 原字节一致。CONTRACT_DRAFT、IMPLEMENTATION=NOT_IMPLEMENTED、PERMISSION_OWNER_APPROVAL=PENDING 保持；NOT_IMPLEMENTED_NEW_SCOPE 限定于本新增委托范围，不否定原有超管读取实现。候选动作、scope、历史/停用可见性、有效期与 cursor 并发语义仍需各职责正式确认后另开实施批次，不以本 PR 的同步或未来合并替代批准。

最终固定 SHA 从干净 archive 新执行拒绝定向、全量测试/vet/mod verify、Windows 构建和 OpenAPI/冻结 Envelope 字节核验；真实命令、原始输出、跳过原因、产物哈希与远端回读由本轮外部证据绑定，下文206及旧PR217等数字仅为历史。Skill 当前清单身份/所有文件/原 validator 重新验证，完整 Skill suite 依同会话未变包/环境分析复用原证据并明确未重跑。当前是 SINGLE_AGENT 紧耦合同步，下文并行分工按原批次解释。保持原 Draft，等待第二轮独立审核；不合并、不部署、不创建 RC，不连接真实公司服务或数据库。

## 初始批次基线（历史）

初始基线main c7b66613a6e4f736c87604bcbadbf480c7bff0c7；中心main36c12d5及管理读取V1.1实读。DEVELOPMENT/GRANTED允许本地设计/测试；RELEASE未授权。Skill1.6.3本批固定MANIFEST/原validator/必需哈希及完整162项159PASS/3symlink SKIP通过。分支feature/ops-core-delegated-admin-read-v1；独立工作树，其他仓库只读。总控MULTI_AGENT，本agent独占本设计和拒绝路径测试，root最终整合/Git/固定SHA。

## 当前边界与差距

managementReadBrand先requireAdmin，普通/委托员工在查询品牌/目标员工前拒绝403。现有application的employee.grant.manage是写授权范围，不是管理视图读取，不能推定能读未开通应用/任意员工。Brand/ModuleMembership只有父品牌epoch，当前没有独立模块epoch；不得将成员revision或Employee.revision伪造为模块epoch。超级管理员已有边界不变。

## 候选模型（均需单独批准）

新增受控ManagementReadGrant概念，持有actor_employee_id、brand_id、modules集合、target_employee_ids显式集合、read_actions、expires_at、revoked_at、brand_access_epoch、revision及授予者/理由。仅项目负责人批准后才讨论数据库表/迁移与授权接口，不在本PR创建。

候选独立读取动作：brand.application.openings.read、employee.brand.memberships.read、employee.module.memberships.read，均CONTRACT_DRAFT，不加入Application.Actions注册。没有读取动作不得由写动作推导读取；有读取动作也不授予任何写权限。

| 主体 | A应用开通读取 | B1品牌成员读取 | B2板块成员读取 |
|---|---|---|---|
| 超级管理员 | 原全局管理范围，字段与停用历史规则不变 | 原范围 | 原范围 |
| 品牌委托管理员 | 仅grant.brand_id，显式获准全部应用目录或批准的application集合 | 仅grant目标员工集合 | 仅grant目标员工及modules |
| 板块委托管理员 | 必须显式指定其获准module_id；未提供筛选时拒绝，不能泄漏其他模块目录 | 默认拒绝，除非另获独立B1动作与目标员工范围 | 仅获准module及目标员工；省略module筛选的行为待消费者确认 |
| 普通员工/未认证 | 拒绝 | 拒绝 | 拒绝 |

目标员工范围使用显式ID集合，不开放任意员工搜索。不因其他品牌存在该员工而泄漏存在性：先检查调用者当前scope与请求brand/module/target，再做目标读取，scope外统一按最终批准的隐藏策略拒绝。是否允许品牌内“全部成员”动态范围、能否读取历史失效成员、板块管理员B1需求都必须负责人确认，不能在本期默认放开。

父品牌停用：超管仍按现契约看历史；委托管理员默认拒绝（待批准是否允许只读历史）。员工停用、grant到期/撤销、父成员失效、旧品牌epoch均立即拒绝；恢复必须显式重新授权。模块epoch若业务确需独立代次，应中央ADR/API/模型批准后新增，当前只能验证现有父品牌epoch与模块成员状态/revision，不声称具备独立模块epoch。

分页保持当前items/next_cursor、20默认与1–100，cursor签名绑定actor/brand/target/module/filter/limit、品牌epoch、当前scope grant revision及必要父版本。每页重检scope；撤权/到期/版本变化使旧cursor无效且不得消费台账。scope变化与消费/SELECT之间的并发线性化点需批准：推荐共享事务内读取锁定有效grant并确认版本，在原独立cursor消费前重检；不得仅靠缓存或旧cursor授权。跨HTTP请求不承诺快照。

授权配置变更必须留既有数据库管理审计；三个GET继续不写业务审计/业务幂等，只允许V1.1 cursor_consumptions运营写。可由另行批准的安全运营日志记录拒绝，但不得借此修改冻结GET审计边界。授予/撤销接口、审计字段、有效期上限和scope规模上限均未冻结。

## 批准问题与验证矩阵

| 需要确认 | 准入结果 |
|---|---|
| 三个新read动作名称及授权主体/写入方式 | PENDING，不注册 |
| 品牌/板块管理员可读目标员工集合与历史/停用策略 | PENDING，默认拒绝 |
| A全应用目录与模块过滤语义，B1单对象/板块管理员资格 | PENDING，不改Portal |
| module_epoch是否确需新增、父子继承是否仅收窄 | PENDING，不造epoch |
| 有效期上限/规模/并发线性化点/授权变更审计 | PENDING，不开发迁移 |

批准后逐项测试：超管正常与停用品牌历史；品牌委托合法品牌和目标集合；板块委托合法P1；普通员工403；跨品牌/跨板块/目标员工越界；父品牌成员失效、员工停用、grant到期/撤销；品牌epoch恢复旧grant拒绝；模块成员撤销/未来模块epoch；并发撤权与cursor消费；不同read/write动作不相互推导；非法/篡改/跨主体cursor和数据库故障503。

当前可执行回归仅证明未扩权：已有写权限、不同模块/无目标、过期/撤销/旧epoch的普通员工仍不能访问三个管理读取；超管原范围保持。不能把这些拒绝测试说成委托模型已经实现。

| 验收 | Gate | 本批范围 |
|---|---|---|
| A1 | G1 | Skill/基线/中央契约与授权实读、现模型差距搜索 |
| A2 | G2 | CONTRACT_DRAFT模型、字段/epoch/分页待批事项明确 |
| A3 | G3 | 原拒绝测试、无注册动作/无扩权 |
| A4 | G4 | 本批拒绝回归与原Core测试按实际报告 |
| A5 | G5 | 无新运行时组件，固定SHA构建由root记录；真实身份NOT_RUN |
| A6 | G6 | 单一批准清单和消费者语义，不将草案当已冻结 |

DOCS_NO_CHANGE(API_CONTRACT/ARCHITECTURE/DATABASE)=没有实现API/模型/运行架构变化。SOURCE_OF_TRUTH=当前Core权限实现；设计不是第二套运行状态。无性能/提效证据，不声称生产可用。RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；LIVE=NOT_RUN；DONE_WHEN=设计和当前拒绝回归提交DraftPR供批准，不等于委托功能完成。NEXT_ACTION=项目负责人确认独立读取scope与动作后，另行实施。


## 初始批次工作源码实际验证（历史）

206 PASS（含子测试）/5 SKIP/0 FAIL；go vet ./... PASS。Go1.27.3 Windows/amd64、CGO0、GOTOOLCHAIN=local、GOPROXY=off、GOFLAGS=-mod=readonly；两真实数据库配置入口清空。四个真实引擎入口与仅子进程helper跳过。新增当前拒绝边界父测试及8子情形共9项PASS，不表示草案授权已实现。原始targeted.log、full-working.log、vet.log和agent-results.json保存在独立批次artifact；最终固定SHA复验及Git交付由root绑定。
