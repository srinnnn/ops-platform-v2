---
document_id: OPS_CORE_MANAGEMENT_READ_API_V1
title: "管理读取 V1 目标卡与本地验收"
version: V1.0
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-09
maintainer: "项目负责人；SINGLE_OWNER_THREE_ROLES，实名待登记"
applications: "ops-core；Portal为只读消费者"
related_adrs: "ADR-019 APPROVED；其他契约按文档中心"
---

# OPS_CORE_MANAGEMENT_READ_API_V1

> 本文保留PR6/73ffacc历史目标与当时证据，不作为当前Cursor存储或绝对无写入规则。当前契约为中央36c12d5合并的V1.1，当前实现与验收见[CURSOR_CONTRACT_ALIGNMENT_V1](CURSOR_CONTRACT_ALIGNMENT_V1.md)及[API_CONTRACT](API_CONTRACT.md)。

目标：复用现有Core，提供A开通配置、B1品牌成员、B2模块成员真实管理读回；只新增GET，不改写接口/权限算法/模型/迁移/依赖/OIDC/冻结Envelope。USER_ENTRY=既有员工会话访问/api/core/v1；CALL_CHAIN=Auth→requireAdmin→Core单库SELECT→投影；SOURCE_OF_TRUTH=Application/BrandApplication、Brand、Employee、BrandMembership、ModuleMembership。Portal与文档中心不在写入范围。

BASE_SHA=9f9d4282792ed6092db17f9f9df0a50aa9099f7e；BRANCH=feature/ops-core-management-read-api-v1；remote=srinnnn/ops-core。起始工作区干净，原a60aa38分支保留，核对远端main后新建分支；无reset/clean/stash，main不移动。

CURRENT_PROJECT_STAGE=DEVELOPMENT；development_authorization=GRANTED，release_authorization=NOT_GRANTED。最新中央main640d85b713ef62084128727223c4100b2f263ed5已实际包含APPROVED OPS_CORE_MANAGEMENT_READ_API_V1_CONTRACT、DOCUMENT_INDEX、Owner及Consumer专项记录；API_OWNER_APPROVAL/PORTAL_CONSUMER_APPROVAL/PERMISSION_SCOPE_APPROVAL=APPROVED，批准模式SINGLE_OWNER_THREE_ROLES。实名待登记不要求额外签署。原Envelope/Runtime其他门禁不混同该专项。与旧f8f9f927比较，中央只改契约及对应登记五文件，其他已读架构/AGENTS/ADR不变；本仓不改中央或假称新合并。

Skill1.6.3完整实读，固定MANIFEST=f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59，实际匹配；必需references与原validator哈希匹配，原validator PASS/81文件。完整Skill测试162项，159通过、3因主机不能创建符号链接跳过、0失败。包测试不是Core验收。

REUSE=现有模型/可信身份/requireAdmin/统一错误、mgCursorSecret签名/分页默认值；EXTEND=三新路由的有界SELECT与null/effective投影、只用于新路由的签名cursor nonce消费；不改原mgPage行为。AGENT_MODE=MULTI_AGENT：root独占生产代码/文档/生成器/Git/Go验证，/root/management_read_tests独占management_read_test.go，/root/management_read_review只读审查不计开发人数；最终统一集成，不将子agent静态结论相加为测试PASS。

| ID | Gate | 验收 |
|---|---|---|
| R1 | G1 | Skill、远端/干净工作区、三角色中央正式批准及基线核实 |
| R2 | G2 | A/B1/B2分别正确真实revision、configured/null、epoch和effective；OpenAPI新增三路由且不改Envelope |
| R3 | G3 | 未登录/普通/委托不可表达范围/跨品牌拒绝，不泄漏目标存在性；数据库异常503，无业务写入 |
| R4 | G4 | 三接口正常/异常/停用/缺行/分页/cursor/并发/故障/原权限幂等错误分类回归 |
| R5 | G5 | 固定commit干净源码测试/vet/modverify、Windows编译与哈希；生产/目标部署不属本轮，不创建RC |
| R6 | G6 | API字段、空状态、错误恢复及委托限制可供Portal审查；不开发UI或声称真实运营提效 |

分页预算：A SQL keyset LIMIT<=101；B1唯一成员最多1行；B2固定P1-P4最多4行；nonce台账每App最多10000、TTL5分钟、原子一次性消费，过期才清理；容量满503。单实例本地实现，不承诺负载均衡多副本cursor共享、真实引擎吞吐或跨页静态快照。继续请求仍重新鉴权；SQL/事务失败也不复活已消费cursor，从第一页重新读取。B1按批准的具体单对象示例，集合分页通则不改变其响应。

权限限制：管理视图涵盖未配置应用、停用品牌和目标员工历史；现有应用动作授权没有品牌级目录读取与目标员工可管理集合，无法安全表示的委托范围按批准条款fail-closed。当前三路由只允许原有效超管；普通/委托403先于目标员工/品牌存在性检查。不新增动作、不把已有写权限自动当新GET范围，不改requireAdmin/authorize。

测试环境：既有Go1.27.3/windows/amd64、CGO=0；GOTOOLCHAIN=local、GOPROXY=off、GOFLAGS=-mod=readonly、GOENV=off；复用本地依赖不下载；每次清空OPS_CORE_TEST_MYSQL_CONFIG/OPS_CORE_TEST_POSTGRESQL_CONFIG，仅隔离SQLite/合成身份。先定向ManagementRead，再go test -count=1 -json ./...、go vet ./...、go mod verify。OpenAPI临时生成、完整审查新增三GET及查询/响应schema后更新；冻结schema原字节保持。最终命令结果与源码/产物SHA由外部不可变交付记录绑定，不在文档中自引用最终提交hash。

GIT_AUTOMATION_MODE=COMMIT_PUSH；PUSH_AUTHORIZATION=YES（仅本仓feature分支、127.0.0.1:7897代理）；逐文件暂存、全diff/敏感审查、commit/push/远端SHA读回/Draft PR，不合并/发布/部署/LIVE。无真实MySQL/PostgreSQL/UAC/NAS/数仓/Worker连接，不能用SQLite替代真实集成。

DONE_WHEN=三接口本地代码/测试及OpenAPI、适用门禁通过，固定SHA推送并创建Draft PR；只宣称本轮范围，委托不可表达范围仍明确拒绝。RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED/LIVE=NOT_RUN；RELEASE=NOT_AUTHORIZED；没有启动独立后台服务，不清理旧证据/工作树，不更新正式CURRENT入口。

NEXT_ACTION=停止等待ChatGPT对最终SHA独立审核；其他真实集成/权限模型扩展须独立授权。

## 工作源码实际结果

三接口定向及全量回归110 PASS（含子测试）/2 SKIP/0 FAIL；跳过仅真实数据库。vet/mod verify通过，Skill完整包159通过3symlink跳过无失败。OpenAPI临时生成审核新增三GET，原50路径完全不变，现53路径/59方法组合；冻结Envelope未变。实际Windows构建/最终源码复验与产物哈希在固定提交外部记录中绑定。内部独立只读复核不替代ChatGPT最终审核；没有执行race检测、真实数据库矩阵或Portal真实运行联调。
