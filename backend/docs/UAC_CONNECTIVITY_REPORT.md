---
document_id: OPS-CORE-UAC-CONNECTIVITY-REPORT
title: "M2 UAC 通信预检与后续联调"
version: V1.0
status: REVIEW
created_at: 2026-11-10
updated_at: 2026-11-10
maintainer: "项目负责人及IT对接人待登记"
applications: ops-core
related_adrs: "ADR-019、ADR-020（APPROVED）"
---

# OPS_CORE_COMPLETE_DELIVERY_V1 / M2

INITIAL_M2_BASE_SHA= `c7b66613a6e4f736c87604bcbadbf480c7bff0c7` （历史起点）；CURRENT_SYNC_MAIN_SHA= `e1584230675b8deddb37cadd936214cd09033a75` ；BRANCH=feature/ops-core-uac-connectivity-v1；文档中心main `36c12d5067af2f6288642bb99a25ab9dc4f5daf9` ，DEVELOPMENT/GRANTED。用户已明确UAC需其在BEE申请，真实测试暂缓；当前交付仅离线入口及合成测试，不接触公司身份服务。最初M2开发时M1 PR8尚未合并；本轮同步的main已包含PR8、PR9和PR17，此处不再把旧事实作为当前基线。PROJECT_SCOPE=Core only；GIT_AUTOMATION_MODE=COMMIT_PUSH，最终固定源码验证与DraftPR由主agent统一执行，不合并/发布/RC/LIVE。

## 唯一验收与门禁

Skill1.6.3实际完整读取，固定MANIFEST f70b17c209046cd9adce02cc3fccccc59bdd7eec83ff5c8aa1f9505a4bef6b59；本批原validator与162项完整测试当前receipt见外部m2/skill-gate.json，PASS后才实施。references23/24/25及原validator哈希匹配，版本不升级。

| ID | Gate | 本地必备验收 |
|---|---|---|
| A1 | G1 | 当前Skill、main/分支/工作树、中央授权与原OIDC实际搜索；独立worktree |
| A2 | G2 | 公开入口仅校验配置URL语法；现有Core同源HTTPS端点语义由测试私有runner合成验证，不改变OIDC或开启真实Discovery |
| A3 | G3 | 公开Check/CLI始终离线，execute及任意ref在触网前拒绝；无DNS/TCP/代理/HTTPS或凭据请求；TLS/无重定向仅在私有合成测试验证 |
| A4 | G4 | 合成TLS正常/错issuer/跨源/降级/重定向/超时/超限/私密字段及CLI拒绝；不冒称真实测试 |
| A5 | G5 | 固定SHA离线构建、全量回归/vet/依赖校验；真实UAC及目标环境NOT_RUN |
| A6 | G6 | 明确离线结果、执行拒绝、未来准入条件和IT待填信息，不输出敏感报告、不自动转登录 |

## 差距与最小扩展

| 能力 | 最初M2基线（历史） | 当前实现与边界 |
|---|---|---|
| OIDC授权码/PKCE/JWKS/Session/刷新/退出 | 已有internal/core/oidc.go；当前Discovery使用issuer派生URL且要求同源HTTPS | REUSE不重写，不改业务/认证流程 |
| 无登录通信诊断 | 无独立入口 | cmd/uac-preflight + internal/uacpreflight公开路径仅离线；网络runner仅编入_test.go，不在生产包内 |
| 正式IT参数/BEE注册 | 未提供 | BLOCKED_EXTERNAL_CONFIRMATION；示例issuer和Discovery留空，不猜SIT地址 |
| 原接口/模型/依赖 | 已存在 | DOCS_NO_CHANGE(API_CONTRACT/DATABASE)，无路由/模型/迁移/依赖/Envelope变化 |

调用链：CLI读取最多8KiB非秘密JSON→配置语法验证→仅配置状态报告；有效配置的 `--execute` 请求→UAC_NETWORK_EXECUTION_DISABLED。任何 approval_ref 均不能授权DNS/TCP/代理/HTTPS，loopback也没有公开豁免。无数据库/凭据库调用、外部写入或登录/Token交换。测试私有runner仅在合成loopback夹具中验证历史通信边界，不提供CLI/生产开关。

## 使用与边界

从config/uac-preflight.example.json另建非秘密配置，以 `uac-preflight --config <非秘密配置>` 做离线检查。URL字段只校验HTTPS默认443或显式443、同源派生Discovery、无userinfo/query/fragment；timeout_seconds只校验1–10，proxy_mode只校验direct/environment枚举，均不会建立超时计时器、读取系统代理或发起通信。配置语法通过不代表目标已批准或真实服务可用。

对有效配置添加 `--execute`，不论 approval_ref 是否为空或填写任意字符串，均固定拒绝 UAC_NETWORK_EXECUTION_DISABLED，DNS/TCP/TLS/Discovery/登录保持NOT_RUN；无效配置按原配置错误拒绝，也不触网。approval_ref仅保留兼容字段，不能替代可信端点审批或成为执行凭据。当前不能通过补齐IT契约、开关或本地地址打开网络。

未来真实通信必须另行实现可信端点准入机制，将批准记录、精确地址、DNS解析目标和执行权限绑定，并取得新的动作授权。IT参数本身及非空引用不是这种机制；未来方案也不能绕过TLS、公司代理或CA规则。

### 仅测试私有runner：不是公开执行能力

runner_test.go仅被go test编译。合成loopback TLS夹具继续验证：issuer严格相等，同源HTTPS授权/Token/userinfo/JWKS及可选端点策略；证书校验、拒绝重定向、1MiB响应上限、阶段超时和无Cookie/Auth/请求body/秘密。direct/environment的DNS/TCP分离与TLS状态推断只描述测试私有行为；它们不是当前CLI网络能力，也不把代理成功当直接连接成功。测试保留已验证握手后响应头超时的PASS/FAIL/UNKNOWN分类及外层代理握手不能证明源站TLS的断言，不运行公司代理或身份服务。

输出仅状态和固定错误码，不包含原始响应、endpoint、地址或底层错误。不保存报告到固定文件，不获取/持久化真实Token。合成测试只用loopback TLS fixture；测试私有runner绕过443限制仅为fixture，不存在可执行正式测试身份/证书绕过参数。日志或报告不替代业务审计。

## 本轮真实状态

DNS_STATUS=NOT_RUN；TCP_STATUS=NOT_RUN；TLS_STATUS=NOT_RUN；DISCOVERY_STATUS=NOT_RUN；ISSUER_MATCH=NOT_RUN；ENDPOINT_POLICY_MATCH=NOT_RUN；JWKS_URI_VALIDATION=NOT_RUN；UAC_LOGIN_STATUS=NOT_RUN。合成用例通过状态与最终源码SHA、命令/时间/原始输出以外部交付记录为准。

待BEE/IT提供：Issuer、Discovery URL、Client ID、安全秘密引用、精确callback白名单、claim映射、测试账号、scope、网络白名单、代理/CA。真实登录、员工绑定、refresh/logout及撤销仍须独立真实验收，不将现有合成OIDC结果改写为真实成功。RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYMENT=NOT_AUTHORIZED；LIVE=NOT_RUN。

代码复核发现初始通用HTTP错误将已验证TLS后的响应头超时误记TLS FAIL；先用合成TLS延迟响应头用例复现，再添加有锁httptrace握手证据。失败和修复后原始日志见tls-header-timeout-before.log / tls-header-timeout-after.log；真实UAC状态保持NOT_RUN。

## PR #10 P1 历史修复与当前安全边界

历史P1修复提交 `a24bdf827acc463d39a295602af5202288df5eed` 已将当时main `c617437a9ac46999c22808a5e3e851274a6113a1` 合入PR10分支并保留MySQL离线工具；该SHA不是当前main。本轮同步基线为 `e1584230675b8deddb37cadd936214cd09033a75`。当前统一规则如下：当前公开Check与CLI仅离线，真实网络执行完全关闭；有效配置提交 `--execute` 时，不论 approval_ref 是否为空，均在任何DNS、拨号、代理或HTTPS调用之前拒绝并报告 UAC_NETWORK_EXECUTION_DISABLED；未请求execute时仅返回离线配置状态，所有网络/登录阶段NOT_RUN。loopback也没有公开豁免。原网络runner仅保留在_test.go供既有合成TLS测试，生产包无网络构造或执行路径；原OIDC登录系统不变。

以后若开放真实通信，必须另行实现可信端点准入机制并取得真实执行授权，将批准记录、精确地址、DNS解析目标与执行权限绑定；非空字符串、域名格式合法或loopback均不是批准。不绕过公司TLS/代理/CA。当前缺可信目标清单，真实UAC始终NOT_RUN；外网/内网/link-local/localhost/解析变化目标均不触网。本轮失败复现使用注入的本地失败transport，未连接真实目标；最终固定SHA回归与产物见外部报告。不合并、RC、部署或LIVE。
