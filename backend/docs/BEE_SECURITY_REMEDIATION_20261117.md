# BEE 安全扫描整改 — 2026-11-17

任务：`OPS_CORE_BEE_SECURITY_REMEDIATION`。基线：`7899b23ac3b18042858ab4c15dd7d25137c0c273`，分支：`codex/core-bee-security-remediation`。本次修改依赖锁、已核实误报的逐行注释及 Docker 构建上下文白名单；API、权限、数据库迁移、Docker 用户与业务语义不变。

## 来源与数量

BEE #6 / ID 1340713 在上述源码构建成功，公司 Go 1.26.8、Docker 26.1.3、slave-node212；回归 284 PASS / 3 SKIP。实际基础镜像摘要为 `sha256:94c729f9774b3e29187cb481756e489bddb7212e1bae6c3412e7abc84f6fbab2`，vmuser UID/GID 700。二进制 SHA256 为 `00511744a89c7ef534f77c6e5e5155d710385fbcee38340860c6bc5cde9763ed`；镜像 ID 为 `sha256:cbe59c3c9ffa6f3131932d9505713ff1b1216408a4b0151435ff65a91049542b`，容器版本读回同一源码 SHA。均为整改前证据。

通知中的 7 项是 2 严重 + 5 高危。BEE 可见汇总实际为 Gitleaks 5 项及 SCA 4 项，另有中危、低危各 1 项。详细平台被公司 UAC 拒绝（基础服务平台无权限），因此无法确认公司规则版本、去重方式及逐条扫描行号。已向负责人申请不含秘密的定位信息；没有绕过访问限制或改告警状态。

## 依赖修订

| 模块 | 原版本 | 固定版本 | 依据 |
| --- | --- | --- | --- |
| golang.org/x/text | v0.29.0 | v0.41.0 | [GO-2026-5970](https://pkg.go.dev/vuln/GO-2026-5970)、[GO-2026-6629](https://pkg.go.dev/vuln/GO-2026-6629) |
| github.com/go-jose/go-jose/v4 | v4.1.4 | v4.1.9 | [官方安全公告](https://github.com/go-jose/go-jose/security/advisories)、[发行说明](https://github.com/go-jose/go-jose/releases/tag/v4.1.9)；包含 4.1.5–4.1.7 安全修复及后续兼容修正 |
| filippo.io/edwards25519 | v1.1.0 | v1.1.1 | [GO-2026-4503](https://pkg.go.dev/vuln/GO-2026-4503) |
| golang.org/x/sys | v0.27.0 | v0.44.0 | [GO-2026-5024](https://pkg.go.dev/vuln/GO-2026-5024) |

x/text 的版本约束使 x/sync 必须由 v0.17.0 升至 v0.22.0；Core 的 pgx/puddle 生产链使用其 semaphore，因此一并验证。完整模块图的工具依赖 x/tools、x/mod 会随 x/text 改变，但未进入 cmd/core 生产包图。不使用 latest、tidy 或更换 Go 版本；仍要求 Go 1.26.0，保留 go.sum 和校验数据库。go-jose 安全修复默认拒绝超过 4096 位的 RSA JWK，未放宽此限制；合成 RSA2048 OIDC 回归通过，真实 UAC 密钥兼容性仍需启用前核验。

## Gitleaks 核对

本地使用官方 Gitleaks v8.30.1，发布包校验和验证通过，默认完整规则扫描当前源码，报告只保留路径、行号和规则，不保留匹配值。基线共 10 个匹配，位于以下 5 个文件：

| 文件 | 匹配数 | 源码核实 |
| --- | --- | --- |
| internal/core/file_upload_lifecycle.go | 1 | 十六进制字符校验字母表 |
| internal/core/oidc.go | 1 | 十六进制字符校验字母表 |
| internal/core/operation_receipt_unknown_test.go | 3 | 合成回执幂等请求 UUID |
| internal/core/operation_receipt_write_test.go | 2 | 合成回执幂等请求 UUID |
| internal/core/operation_receipt_upload_test.go | 3 | 合成回执幂等请求 UUID |

这些匹配不是认证凭据：字符表仅用于 Trim 校验；测试 UUID 仅作为 Operation/Idempotency 请求标识，测试身份由独立 SyntheticIdentity 决定。没有发现这些匹配值被用作数据库密码、UAC 密钥或签名密钥。

仅在这 10 个已逐行核实的位置添加带理由的 `gitleaks:allow` 注释，保持原表达式、测试数据与断言不变。没有禁用 generic-api-key、排除整个测试目录、添加全局正则白名单或修改 Git 历史。这属于误报说明，不宣称修复了真实凭据泄露。公司 5 项与本地 10 个匹配是否采用按文件聚合，尚须详细报告确认，不能仅凭文件数量相同下结论。

默认规则复扫 0 匹配；用 `--ignore-gitleaks-allow` 忽略注释重新扫描，仍须且只须命中原来的 10 个位置，确认本次匹配集合未改变；豁免范围经逐行 Diff 审核。历史提交中的原匹配仍保留，应由安全负责人依据定位及合成证据处理历史误报；不重写历史。

## 构建交付内容

按用户要求，最终运行镜像不得携带测试源码、合成测试文件和测试日志。实际反例检查发现原 `.dockerignore` 放行父目录时也包含了 dist/bee 下的日志及额外文件；已在父目录例外之后重新排除子项，再精确放行 `dist/bee/ops-core`、`ops-core.sha256`、`build-info.txt`；Dockerfile 也只 COPY 这三项，不复制源码或配置。Go 的 `*_test.go` 不参与服务二进制编译。初始化命令所需的正式品牌候选清单及 Schema 属于业务资源，不作为合成测试文件删除。

测试在打包前执行，源码中的回归测试继续受版本管理。Jenkins 的测试日志是独立验收证据，不进入运行镜像；源码扫描仍可能扫描这些文件，因此不能用删除源码测试来代替误报核实。反例使用额外 go-test.jsonl 和 synthetic-fixture.json，原规则会带入、修正规则必须排除。最终固定版本的镜像增量文件清单与构建上下文核验记录在交付证据中；本机替代基础镜像验证不冒充公司镜像复验。

## 验证与门禁

本轮隔离 Linux Go 1.26.2 集成回归 284 顶层 PASS / 3 SKIP，gofmt、go vet、go mod verify、OpenAPI 字节核对通过。Core OIDC/UAC/SQLite 定向 24 顶层 PASS（1 子场景 SKIP）；依赖上游测试 238 顶层 PASS / 4 SKIP，另有上游主动跳过的 1068 个子场景；Windows 原生 TestRoundtripNTUnicodeString 通过。SKIP 不计为通过。真实 MySQL/PostgreSQL、真实 UAC 和全源码 govulncheck 本轮 NOT_RUN；官方漏洞版本比对不冒充可达性分析。最终固定源码构建及产物哈希在 PR 交付记录中登记。公司整改后重扫 `NOT_RUN`，逐条告警映射 `PENDING`。本地扫描不代替雪鸮平台关闭告警，构建 PASS 不等于安全门禁 PASS。

`RELEASE_CANDIDATE=NOT_CREATED`；`PRODUCTION_DEPLOYED=NOT_RUN`；`LIVE=NOT_RUN`。实际 UAC、目标数据库、Secret 注入、Pod 网络和卷权限未在本次接入。下一步是审核固定提交，再按单独合并批准同步 main，重新构建并复核公司扫描。
