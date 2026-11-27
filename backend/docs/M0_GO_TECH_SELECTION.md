---
document_id: OPS-CORE-M0-GO-TECH-SELECTION
title: "Core Go 技术选型与依赖静态核对"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-16
maintainer: "ops-core 技术负责人实名待核实"
applications: "ops-core；API 消费者为 ops-portal、P1-P4、未来 Agent/Worker"
related_adrs: "ADR-019；ADR-004、ADR-005、ADR-012、ADR-018"
---

# M0 Go 技术选型与依赖静态核对

> 2026-11-16 后续决策：用户确认按公司现有 Go 版本重建 BEE Dockerfile 分支。本轮将最低版本调整为 Go 1.26.0，保留所有依赖版本及 go.sum，使用已有 Go 1.26.2 重新验证。BEE 采用构建节点编译、公司基础镜像打包，操作说明与当前验收见 [DEVELOPMENT](DEVELOPMENT.md#bee-镜像构建) 和 [CHANGELOG](CHANGELOG.md)。下文保留 2026-11-09 静态核对历史，不再作为当前 Go 1.27 最低版本要求。

TASK_ID=OPS_CORE_GO_BACKEND_REFINEMENT_V1。本文是唯一目标卡所引用的技术选型评审附件，不能替代目标卡、中心架构或批准记录。

本轮仅静态阅读源码、go.mod、go.sum、已存在依赖缓存和官方公开文档，新增本文。未执行任何 Go 命令，未运行测试、构建、模块解析、下载、安装、tidy、服务启动、数据库连接或迁移、UAC/OIDC 联调。没有把既往结果重记为本轮 PASS。

## 1. 依据与范围

- 已实际读取安装的 software-delivery-control 1.6.3 完整入口、references/23、24、25、04 和适用目标卡/开发模板；本附件按 STATIC_REVIEW 记账，不提供运行证据。
- 文档中心基线：main `f8f9f9270d47e39f37822a31e59cf52a28a68cba`。已按该提交实际读取 [ADR-019](https://github.com/srinnnn/ops-platform-docs/blob/f8f9f9270d47e39f37822a31e59cf52a28a68cba/05_DECISIONS/ADR/ADR-019.md)，文档状态 APPROVED，批准仅为语言分层。
- Core 保持 Go；P1-P4 业务工具后端采用 Python；Portal 仅统一前端。本文不改变六应用、API 协作、数据库隔离、四级权限与业务任务所有权。
- 本次保留现有 Go 实现。真实身份、生产数据库、NAS、数仓、执行端、B2、安全、部署与 RELEASE 准入分别核对。
- 下述框架、依赖、工具链策略仍为 REVIEW；没有由 agent 标记为 APPROVED。公司支持的 Go 版本、构建环境和运行环境尚未确认。

## 2. Go 版本与工具链

### 2.1 当前声明与静态事实

`go.mod` 当前声明 `go 1.27.0`，没有独立 `toolchain` 行。根据 [Go Toolchains 官方说明](https://go.dev/doc/toolchain)，`go` 行规定模块的最低 Go 版本，不是精确补丁版本锁，也不是目标部署批准；实际选择还受到所执行的工具链、GOTOOLCHAIN 和工作空间配置影响。

2026-11-09 实读 [Go 官方下载清单](https://go.dev/dl/?mode=json&include=all)：`go1.27.0` 和 `go1.27.3` 均有 `stable: true` 条目。因此不能把 1.27.0 说成未发布版本。此处只读取清单，没有下载工具链或依赖。

调查时读取的本地 Go 工具链安装目录（以开发环境工具链配置为准）下的 `VERSION` 文件内容为：

```text
go1.27.3
time 2026-10-19T22:20:36Z
```

这证明目录中 VERSION 文件的内容；本轮未执行该目录的任何程序，不据此声称工具链可运行、完整性已验证或公司批准使用。

### 2.2 本轮保留与后续约束

1. 保留项目当前最低线 `go 1.27.0`，不自动降低或提高。已读直接依赖的 go.mod 中最高最低版本为 Go 1.26.0；不能声称这些依赖全部强制要求 Go 1.27。项目最低线与依赖最低线分别记录。
2. 在获准的后续验证中，显式使用经批准的具体补丁版本，建议以已有 1.27.3 作为待验证候选。使用 `GOTOOLCHAIN=local` 防止自动切换或下载；本轮没有设置、调用或验证该策略。
3. 指定工具链不足以满足 go.mod 时应拒绝执行，不改写 go.mod 规避。若公司只允许较旧版本，先评审源码/API、直接及间接依赖最低要求和安全影响，再决定技术变更；不自动降级依赖。
4. 后续构建记录须绑定源码 commit、go.mod/go.sum、具体 Go 补丁版本、工具链来源与 SHA256、GOOS/GOARCH、CGO、GOTOOLCHAIN 和实际构建参数。工具链目录名、版本声明和可执行产物分别核验。
5. Go 通常编译为包含运行时的应用程序；目标机器未必需要 Go SDK，但构建平台支持、目标 OS/架构、系统组件、证书、秘密存储和服务托管仍需公司确认，不能从本机工具链推导 BEE 可部署。

## 3. 保留 net/http 与现有工程边界

入口位于 `cmd/core`；`internal/core` 使用标准库 `net/http`、ServeMux、请求与响应结构及受控 HTTP Client。静态命中包括 `cmd/core/main.go`、`internal/core/core.go` 和各模块路由。

保留现有 HTTP 实现，本轮不引入 Gin、Echo、新配置框架、日志框架、消息队列、Redis 或额外服务。没有当前缺口证据支持更换 HTTP 框架。保留 GORM 数据访问及分模块的 management、oidc、auditing、files、warehouse、automation，不把 Core 变成 P1-P4 业务任务总控。

现有源码使用 HTTP 方法/路径模式、PathValue 等标准库能力；最低版本政策不能只凭这几个 API 的历史引入版本推导，仍需覆盖全部源码与完整依赖闭包。本文没有进行编译或最低版本兼容性测试。

## 4. 九项直接依赖逐项静态核对

下表的版本来自当前 go.mod；最低 Go 版本来自已存在缓存中相应版本 go.mod 的完整正文。用途来自仓库源码实际 import 与调用。它们不构成模块解析、缓存完整性、安全扫描或运行兼容性通过。

| 直接依赖与当前版本 | 该模块声明的最低 Go | 实际用途与源码命中 | 本轮结论 |
|---|---|---|---|
| `github.com/coreos/go-oidc/v3 v3.21.0` | 1.25.0 | oidc.go 使用 NewVerifier、NewRemoteKeySet，提供成熟 OIDC/JWKS 与签名校验 | REUSE，保留 |
| `golang.org/x/oauth2 v0.37.0` | 1.26.0 | oidc.go 使用 Config、AuthCodeURL、Exchange、TokenSource 和 HTTPClient 上下文 | REUSE，保留；直接依赖最高最低版本 |
| `gorm.io/gorm v1.31.2` | 1.18 | app/core/management/auditing/files/warehouse/automation 使用模型、事务、查询和 clause | REUSE，保留 |
| `gorm.io/driver/mysql v1.6.0` | 1.18 | app.go 中 mysql.Open 为 GORM 提供 MySQL 方言与连接初始化 | REUSE，保留 |
| `github.com/go-sql-driver/mysql v1.8.1` | 1.18 | app.go 直接调用 ParseDSN、FormatDSN，检查凭据边界并设置连接参数；core_test.go 也引用 | REUSE，保留；与 GORM 方言不重复 |
| `gorm.io/driver/postgres v1.6.3` | 1.25.0 | app.go 使用 postgres.Open；缓存源码 postgres.go import pgx/v5、pgtype、stdlib | REUSE，保留 |
| `github.com/glebarez/sqlite v1.11.0` | 1.18 | app.go 中 sqlite.Open；Config.Validate 只在 mode=test 允许 sqlite | 保留测试用途；当前仍是普通源码的直接 import，见下一节 |
| `github.com/santhosh-tekuri/jsonschema/v6 v6.0.3` | 1.21 | automation.go 编译冻结 Envelope、AssertFormat、校验条件结构，并适配既有终止正则 | REUSE，保留；本轮未运行 schema 校验 |
| `github.com/zalando/go-keyring v0.2.8` | 1.18 | app.go 的 OSVault 调用系统秘密存储 Get、Set、Delete | REUSE，保留；目标服务账号能力待确认 |

静态阅读九项直接依赖的声明及本仓 import 后，未发现可据此认定为无用的直接依赖。不执行依赖删除、合并、升降级或 go.mod/go.sum 归一化。

### 4.1 MySQL 两层依赖不是重复实现

已读缓存 `gorm.io/driver/mysql@v1.6.0/mysql.go`，其实际 import `github.com/go-sql-driver/mysql`；该模块 go.mod 要求 v1.8.1。Core 也直接使用同一底层模块解析 DSN，因此底层模块列在直接 require 中有依据。它与 GORM 的 MySQL 方言承担不同职责，不因名称都含 mysql 就删去一个。

### 4.2 SQLite 的用途与构建依赖必须分开

SQLite 在当前配置规则中仅允许 mode=test，不是正式持久化引擎；历史提交 `0f98537` 的测试源码以隔离 SQLite 定义合成验证场景。这里描述该历史源码与既往验证范围，本轮仅阅读，没有执行这些测试，也未复核既往运行结果。它不能替代 MySQL/PostgreSQL 的事务、锁、迁移或并发证据。

但 `github.com/glebarez/sqlite` 目前由普通 `app.go` 静态 import，并非只出现在 `_test.go` 或测试构建标签中。因此它仍进入普通构建的源码依赖图，不能写成“生产构建完全没有 SQLite 依赖”。是否把测试适配器移至独立编译边界，是后续单独评审的可选精简项；本轮保留，未改构建标签或依赖。

已读取缓存 `github.com/glebarez/sqlite@v1.11.0/sqlite.go` 和 `github.com/glebarez/go-sqlite@v1.21.2/sqlite.go`：两者使用 `modernc.org/sqlite/lib`，本仓选择该实现没有直接引入 `github.com/mattn/go-sqlite3`。下游模块 go.mod 中另有测试/生成工具及其他 SQLite 声明，不能仅凭声明判定它们全部进入本应用编译产物，也不能在未解析构建图时宣布整个依赖闭包不存在 CGO。交付目标的 CGO 策略须在后续获准构建中单独核验。

### 4.3 OIDC、JOSE 与 OAuth2 的依赖边

静态确认的链路为：

```text
Core oidc.go
  ├─ coreos/go-oidc/v3 v3.21.0
  │    ├─ go-jose/go-jose/v4 v4.1.4（go 1.24.0）
  │    └─ x/oauth2 要求 v0.36.0
  └─ x/oauth2 当前直接要求 v0.37.0（go 1.26.0）
```

go-oidc 的 go.mod 登记 go-jose，且 oidc/jose.go、jwks.go、verify.go 实际 import 该库。go-jose 的间接依赖有明确验签来源，不属于无依据的重复 JWT 库。Core 直接使用 oauth2 的交换和续期 API，因此其直接声明也有依据。上述仅为源码与声明边，不是本轮执行得到的模块解析结果。

### 4.4 PostgreSQL、秘密存储及其他间接项

- `gorm.io/driver/postgres v1.6.3` 的 go.mod 和源码共同指向 `github.com/jackc/pgx/v5 v5.10.0`；后者声明 Go 1.25.0。pgpassfile、pgservicefile、puddle/v2 等有明确的 pgx 模块声明来源。库包含相关功能，不代表应用允许凭据从任意 passfile/查询参数读取；应用自己的 DSN 白名单仍必须独立保留。
- `x/text v0.29.0` 和 `x/sync v0.17.0` 的缓存 go.mod 均声明 Go 1.24.0；存在 PostgreSQL/GORM 等上游声明边。不能因 Core 没有直接 import 就删除。
- go-keyring 的 Windows 实现使用 wincred，Unix 实现使用 D-Bus Secret Service；go.mod 也登记 wincred、dbus/v5 和 x/sys。它们有平台适配来源，目标平台实际选中哪些包本轮未通过工具链验证。
- root go.mod 的 indirect 标记、下游模块的 require 和实际构建包集合不是同一件事。本轮没有调用 go list、go mod graph、go mod why、go mod tidy 或 go mod verify，也不依据缓存目录是否存在推断最终解析版本或安全性。

### 4.5 当前 go.mod 全部间接项的声明来源

对当前 go.mod 的原文本逐行枚举，实际为 **9 项直接依赖、22 项带 `// indirect` 的条目**，并非 23 项间接依赖。下表完整覆盖这 22 项，没有为凑数新增依赖。

表中“当前版本”只表示根 go.mod 的声明；“上游 require”来自本机既存缓存中对应上游版本的 go.mod 文本。每项至少确认一条真实声明来源，并补充必要的源码 import 位置。读取位置为本地 Go Module 缓存目录（以开发环境 GOMODCACHE 配置为准）；下列上游模块的路径相对该目录按 `<module>@<version>/go.mod` 定位，源码文件在同一模块目录下。

| 根 go.mod 的间接模块 | 当前版本 | 已读到的上游 require 来源及版本要求 | 相关源码静态来源/范围 |
|---|---|---|---|
| `filippo.io/edwards25519` | v1.1.0 | go-sql-driver/mysql@v1.8.1 要求 v1.1.0；GORM mysql@v1.6.0 也登记 v1.1.0 | 底层 MySQL 驱动 auth.go 实际 import，用于其认证实现 |
| `github.com/danieljoos/wincred` | v1.2.3 | go-keyring@v0.2.8 要求 v1.2.3 | go-keyring/keyring_windows.go 实际 import；Windows 秘密后端 |
| `github.com/dustin/go-humanize` | v1.0.1 | modernc.org/libc@v1.22.5 要求 v1.0.1；glebarez/sqlite@v1.11.0 也登记此版本 | libc/probes.go 实际 import；是否选入具体目标构建依赖条件，未执行包图验证 |
| `github.com/glebarez/go-sqlite` | v1.21.2 | glebarez/sqlite@v1.11.0 要求 v1.21.2 | glebarez/sqlite/sqlite.go 实际 import，连接所选 SQLite 实现 |
| `github.com/go-jose/go-jose/v4` | v4.1.4 | coreos/go-oidc/v3@v3.21.0 要求 v4.1.4 | go-oidc/oidc/jose.go、jwks.go、verify.go 实际 import；成熟 OIDC 验签链路 |
| `github.com/godbus/dbus/v5` | v5.2.2 | go-keyring@v0.2.8 要求 v5.2.2 | go-keyring/keyring_unix.go 实际 import；受平台构建条件限制，不据此声称 Windows 运行需要 D-Bus |
| `github.com/google/uuid` | v1.3.0 | modernc.org/libc@v1.22.5 要求 v1.3.0；glebarez/go-sqlite@v1.21.2 也登记此版本 | libc/libc_linux.go、libc_unix.go 等平台源码实际 import；各平台实际选择未运行 |
| `github.com/jackc/pgpassfile` | v1.0.0 | pgx/v5@v5.10.0 要求 v1.0.0；GORM postgres@v1.6.3 也登记此版本 | pgx/pgconn/config.go 实际 import；应用仍独立限制凭据来源 |
| `github.com/jackc/pgservicefile` | v0.0.0-20240606120523-5a60cdf6a761 | pgx/v5@v5.10.0 要求同一伪版本；GORM postgres@v1.6.3 也登记该版本 | pgx/pgconn/config.go 实际 import；库功能存在不构成应用允许任意服务文件的授权 |
| `github.com/jackc/pgx/v5` | v5.10.0 | GORM postgres@v1.6.3 要求 v5.10.0 | postgres/postgres.go 实际 import pgx、pgtype 与 stdlib |
| `github.com/jackc/puddle/v2` | v2.2.2 | pgx/v5@v5.10.0 要求 v2.2.2；GORM postgres@v1.6.3 也登记此版本 | pgx/pgxpool/pool.go、conn.go、stat.go 实际 import；不据整个模块声明断言本应用使用所有 pgxpool 功能 |
| `github.com/jinzhu/inflection` | v1.0.0 | GORM@v1.31.2 要求 v1.0.0；两个 GORM 数据库方言也登记此版本 | GORM/schema/naming.go、relationship.go 实际 import |
| `github.com/jinzhu/now` | v1.1.5 | GORM@v1.31.2 要求 v1.1.5；两个 GORM 数据库方言也登记此版本 | GORM/schema/field.go、soft_delete.go 实际 import |
| `github.com/mattn/go-isatty` | v0.0.17 | glebarez/go-sqlite@v1.21.2 要求 v0.0.17；libc@v1.22.5 要求较早 v0.0.16 | libc/libc.go 实际 import；版本差异据声明记录，不执行版本重选 |
| `github.com/remyoudompheng/bigfft` | v0.0.0-20230129092748-24d4a6f8daec | libc@v1.22.5、glebarez/go-sqlite@v1.21.2 要求当前伪版本；mathutil@v1.5.0 要求较早伪版本 | mathutil/sqr.go 与 mersenne/modpow.go 实际 import；不把整个 mathutil 模块内所有包视为已进入当前产物 |
| `golang.org/x/sync` | v0.17.0 | pgx/v5@v5.10.0、GORM postgres@v1.6.3 要求 v0.17.0；puddle/v2@v2.2.2 要求较早 v0.1.0 | puddle/pool.go 实际 import semaphore；x/text@v0.29.0 的 go.mod 也登记 v0.17.0 |
| `golang.org/x/sys` | v0.27.0 | go-keyring@v0.2.8、dbus/v5@v5.2.2 要求 v0.27.0；其他 SQLite 平台边要求更早版本 | glebarez/go-sqlite/rlimit.go、libc/ioutil_linux.go 等实际 import unix；平台包选择未运行 |
| `golang.org/x/text` | v0.29.0 | GORM postgres@v1.6.3、pgx/v5@v5.10.0 要求 v0.29.0；GORM@v1.31.2 要求 v0.20.0；jsonschema/v6@v6.0.3 要求 v0.14.0 | jsonschema/util.go、validator.go 使用 message；pgx/pgconn/auth_scram.go 使用 secure/precis |
| `modernc.org/libc` | v1.22.5 | glebarez/go-sqlite@v1.21.2、modernc.org/sqlite@v1.23.1 要求 v1.22.5 | glebarez/go-sqlite/sqlite.go、mutex.go 实际 import |
| `modernc.org/mathutil` | v1.5.0 | libc@v1.22.5、glebarez/go-sqlite@v1.21.2、modernc.org/sqlite@v1.23.1 要求 v1.5.0 | libc/int128.go、libc.go 实际 import |
| `modernc.org/memory` | v1.5.0 | libc@v1.22.5、glebarez/go-sqlite@v1.21.2、modernc.org/sqlite@v1.23.1 登记 v1.5.0 | libc/mem.go、memgrind.go 实际 import；具体平台/构建条件选择未运行 |
| `modernc.org/sqlite` | v1.23.1 | glebarez/sqlite@v1.11.0、glebarez/go-sqlite@v1.21.2 要求 v1.23.1 | 两个 glebarez 模块的 sqlite.go 实际 import modernc.org/sqlite/lib |

本表所有条目均找到静态声明来源，无条目被据此删除或重定版本。“找到来源”只排除了无依据地认定其无用；不等于完整模块图、实际构建闭包、漏洞审计或安全性已经通过。若后续锁文件出现本表未覆盖项，且现存缓存不能确认上游边，记录 `PENDING_STATIC_GRAPH` 并保留原声明，不盲删。源码中存在的平台、测试、工具和生成条件也不能通过这些文本边自行解除。

## 5. 版本锁定与安全维护策略（待评审）

保留当前 go.mod/go.sum 配对。后续依赖调整必须有具体缺口、版本差异、最低工具链变化、兼容影响及安全依据；不得自动使用 latest、执行无差别升级，或为适配旧机器静默降级。间接版本变化同样审查。

go.sum 记录模块内容校验信息，不能替代源码 commit、工具链补丁版本、构建参数或产物 SHA256。读取到校验行也不等于本轮已经验证缓存完整性。现有缓存只用于这次只读调查，不把本机缓存内容当正式受信分发源。

本轮对文件原字节做只读 SHA256 记录：

| 文件 | SHA256 |
|---|---|
| go.mod | `d8aa3236bf32cc0e12322d366bf1a98ba4c884ed9d65239ad83c33d2763bcbfbf` |
| go.sum | `32c2fb04ebe6e1a5e14121c38059b11349e546257105f5f9db7cb19e4c2d635b` |

这些是静态文件身份，不是模块缓存完整性、可构建性或依赖安全通过记录。若主任务后续修改文件，应重新绑定而非沿用本表。

## 6. 目标环境未决事项与验证边界

| 项目 | 本轮结论 | 解除条件 |
|---|---|---|
| 公司 Go/BEE 构建支持 | PENDING_COMPANY_CONFIRMATION | 公司确认允许版本、构建镜像/运行方式、目标 OS/CPU、网络与依赖交付政策 |
| Go 1.27.0 最低线、1.27.3 补丁候选 | REVIEW | 技术负责人评审；后续单独授权实际验证，不自动升降级 |
| OSVault 在目标服务账号下可用 | NOT_TESTED | 验证权限、服务会话、存储后端与实际凭据容量，不暴露秘密 |
| Windows 秘密容量 | PENDING_REAL_CONTRACT | 已读 keyring_windows.go 的 Set 限制 value 不超过 2560 字节；当前会话 Token JSON 可能包含多个令牌，需依据实际 UAC 响应验证容量。超限拒绝不等于已支持任意 Token 大小 |
| Linux 秘密后端 | PENDING_TARGET_ENVIRONMENT | 确认 headless/BEE 服务账号是否具备所需 D-Bus Secret Service；不从 Windows 可用性推断 Linux 可用 |
| MySQL/PostgreSQL 实际兼容性 | NOT_TESTED_THIS_ROUND | 获准后各自验证迁移、事务、唯一约束、并发、时区及恢复；不由 SQLite 或只读源码替代 |
| UAC/服务与设备认证、NAS、数仓、Runtime/B2 | 独立门禁继续有效 | 对应正式契约、公司批准及真实环境证据 |

## 7. 本轮收口

已完成：九项直接依赖声明与源码用途静态核对、关键间接依赖来源核对、Go 官方版本信息阅读、版本锁定和目标环境差距登记；仅新增本文。

未执行：任何测试/构建/Go 命令/模块下载或解析/服务运行/数据库迁移和连接/真实 UAC 联调。本文不得作为本轮 T1-T4、LOCAL_BUILD、双数据库、RELEASE_CANDIDATE、PRODUCTION_DEPLOYED 或 LIVE 通过证据。

下一步：由主任务将本文纳入 M0 同一目标卡和差距清单，完成静态评审；实际验证须待用户另行授权。
