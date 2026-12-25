# SIT 部署前置检查 / SIT deployment readiness

这是原版本的现场检查清单。当前候选按[独立授权与回执要求](CORE-GOVERNANCE.md)另验。 / This historical checklist does not authorize or certify the current candidate.

**BLOCKED** · 源码 / source `9eb7f29127a1483a928f66dc8ef6a37520a6f1f1` · 文档中心 / documentation `d120494610f15a7ecb8da3e992ed91550ed428d1` · 2026-11-27

本轮只执行源码检查和隔离测试。SIT 的发布者需补齐下表中的现场回执，才可验证六组件正式交付路径。 / This review exercised source and isolated fixtures. The SIT release owner must supply the site evidence below before the six-component deployment can be accepted.

## 可复现检查 / Reproduce the checks

在合并提交的仓库根目录执行，最后两条在 `backend/` 执行。 / Run from the pinned repository root. Run the last two commands from `backend/` with Go 1.27.3, `GOWORK=off GOPROXY=off GOTOOLCHAIN=local` and cached modules.

| ID | 命令 / command | 观测 / observed |
| --- | --- | --- |
| S1 | `git rev-parse HEAD^{tree} f914a12^{tree}` (quote both revision arguments in PowerShell) | 两个源码树均为 `0462953b2350d12d04ea06d8db8fe0867c138a66`。Same tree as the original acceptance source. |
| S2 | `rg -n 'location\|proxy_pass' frontend/deploy/core-sit.location` | 正式代理覆盖 Core、P4、P1；此配置未提供 P2 工作台、P3 路由。Corporate routes cover Core, P4 and P1. P2 and P3 require a reviewed site routing solution. |
| S3 | `rg -n 'OPS_\|ENV_ORIGIN' functions/delivery/p4/container-entrypoint.sh functions/p4/cli.py backend/config/bee-sit.fragment.example.json` | 识别下列配置名；示例包含占位符。Identified the runtime profile inputs below. The Core fragment contains placeholders. |
| S4 | `go test -mod=readonly -count=1 -json ./internal/core -run '^TestBrandMasterInitialization($\|HistoryAndRollback$\|Conflicts$\|OrphanedReferences$)'` | 4 个顶层测试通过。SQLite 合成库从 0 到 26 个品牌，26 条审计，管理员可见 26，未分配员工可见 0，重放写入 0，初始化前后权限表摘要一致。Four top-level cases passed, including history/rollback, conflicts and orphan references. |
| S5 | `go test -mod=readonly -count=1 -json ./internal/core -run '^Test(BrandMasterPermissionsDisableAndHistory\|BrandMigrationLegacyUpgradePreservesIdentityAndPermissions\|FilesCrossBrandAndDownloadPermissionRevocation\|AuditReadRetainsFilterPermissionsAndCursorScope)$'` | 4 个顶层测试通过。跨品牌文件、下载撤权、审计查询范围及既有授权迁移使用合成数据。Four top-level tests passed using synthetic actors and records. |

## 正式环境输入与证据 / Inputs and site evidence

| 范围 / area | 已核对的源码 / verified source | 待验证项和负责人 / outstanding evidence and owner |
| --- | --- | --- |
| Frontend | `frontend/Jenkinsfile`, `frontend/tools/bee-build-image.sh`, `frontend/Dockerfile`, `frontend/deploy/ops-portal`, `frontend/deploy/core-sit.location`. 正式运行时使用打包的静态 dist；SIT 识别 `ENV_ORIGIN=sit`、`CORE_SIT_SERVICE`、`PORTAL_SIT_SERVER_NAME`、可选 `P4_SIT_SERVICE`。 / The SIT launcher generates upstream routes for the built bundle. | BEE/Ingress owner: supply source-to-image digest, approved DNS, TLS hostname, service ports and P2/P3 same-origin route evidence. 检查静态资源 MIME、同源员工会话及未授权路由拒绝。Verify assets, session forwarding and denial through the deployed origin. |
| Backend | `backend/Jenkinsfile`, `backend/scripts/build-bee.sh`, `backend/scripts/publish-bee-image.sh`, `backend/Dockerfile`. 需静态 Linux 二进制、受控工具包及正式 `dist/bee/config.json`；UID 700、端口 8000。 / Requires prepared release assets and a reviewed site config. | BEE owner: verify digest-pinned corporate bases, package rights, runner/ACR read access, image pull by digest, and Service/targetPort. 提供部署的来源 SHA 及正式镜像 digest。Supply all three deployment manifests/digests. |
| Functions | 旧试点依赖和启动条件见[历史配置 / Original pilot configuration](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/SIT_FIRST_PILOTS.md)。当前 [P4 本机目标](../functions/delivery/p4/README.md)不接收业务配置。 / The local P4 target rejects business profiles. | 逐项核实离线包、独立运行环境、同源路由和授权范围。按服务隔离工作负载和工作区凭据。P3 仅在获准时配置 `OPS_FUNCTIONS_P3_PREVIEW=1`、`OPS_P3_CORE_ORIGIN`、`OPS_P3_PUBLIC_ORIGIN`。 / Verify offline inputs, runtimes, routing and grants. Isolate service credentials. Enable P3 explicitly only when approved. |
| DB/HA | ADR-020, `backend/config/{mysql,postgres}.example.json`, `backend/config/bee-sit.fragment.example.json`, `backend/cmd/core/main.go`, `backend/internal/core/database_portability.go`. SIT 单副本、选择一种引擎，正式配置关闭本地适配器。 / Use a single SIT Core replica with one selected engine. | DBA: confirm intended host/schema/TLS and least privilege, record `database-fingerprint`, take a restorable backup, rehearse versioned migration (`migrate`) and HA contract registration/renewal appropriate to the existing database. 首次建库、已有库升级必须区分；不应在通用启动探针中触发 `OPS_CORE_SIT_FIRST_INIT`、`OPS_CORE_SIT_FIRST_ADMIN` 或 `OPS_CORE_SIT_SOURCE_RENEW`。Confirm existing state and keep one-shot inputs separate from routine startup. |
| UAC/Secrets | `backend/config/bee-sit.fragment.example.json`, `backend/internal/core/bee_runtime_config.go`, `backend/internal/core/oidc.go`, `frontend/docs/PORTAL_EMPLOYEE_UAC_ENROLLMENT.md`. Secret references include `OPS_CORE_DB_PASSWORD`, `OPS_CORE_OIDC_CLIENT_SECRET`, `OPS_CORE_SIGNING_KEY_V1`, `OPS_CORE_ENCRYPTION_KEY_V1`, `OPS_CORE_DOMAIN_HMAC_KEY_V1`, `OPS_CORE_AUDIT_CURSOR_KEY_V1` according to enabled features. | IdP + application owner: confirm SIT issuer/client, exact HTTPS `OPS_CORE_PUBLIC_ORIGIN`, callback `/api/core/v1/auth/callback`, logout return path, DNS/TLS and secret resolution without printing values. 项目留存授权状态、配置版本，不留存 cookie、token、员工标识。Record version and outcome only. |
| NAS/日志 / logs | ADR-023; `backend/internal/core/shared_nas.go`, `shared_nas_linux.go` (same directory), `backend/internal/logging/bee_mount.go`, `backend/config/logging.fragment.example.json`. Core 持有受控文件和任务持久化。 / Core owns controlled files and workspace persistence. | Storage/SRE: verify the selected mount identity and UID/GID using a disposable SIT test object; record hash after write/read, restart and permission revocation. Check independent DB/NAS restore and toolkit catalog checksums. Validate approved log root/archive (example `/service/logs/app`), rotation, correlation IDs and redaction. |
| 探针 / probes | `frontend/deploy/nginx.conf` serves static `/customize_health`; Core `/health/live`, `/health/ready`, `/customize_health`; Functions `/api/health` from listeners. | SRE: record each Pod's image digest, probe port/HTTP status and restart count. Through the real SIT origin also verify each domain's employee-facing route; a health response alone only covers that probe. |

## 后续 SIT 验收与回滚 / Authorized SIT acceptance and rollback

1. **员工 / Employee.** 单独获得 SIT 登录授权后，用批准的普通员工在 Portal 完成登录、跳转回同源、`/api/core/v1/me` 和按品牌/应用读取 permissions；对照同一会话的许可域和未许可域，并验证登出或会话过期后的拒绝。 / With separate approval, verify the OIDC callback, identity, allowed actions, denied scopes and post-logout denial. Use a separate pre-authorized administrative verifier for master-data checks.
2. **品牌 / Brands.** 上表为历史核对。公共版不附项目名单，预览、执行及依赖导入的续签必须停止。按批准的员工、品牌、模块和操作权限逐一核对已有授权与拒绝结果。 / The public build ships without project data. Verify that imports and dependent renewals stop and that approved access and denials remain unchanged.
3. **业务 / Domains.** 以授权的 SIT 测试数据走 P1 员工工作区、P2 同源读写与 CSRF 拒绝、P3 只读预览、P4 幂等草稿和跨域隔离，留存源/镜像摘要和脱敏回读。 / Record real SIT responses and denial-without-mutation for each domain, using approved test data. Persisted files must survive restart and remain inaccessible across unauthorized brands.
4. **回滚 / Rollback.** 发布负责人先记录正在运行的三个镜像 digest、配置版本、旧路由、DB schema/备份和 NAS 快照。任一作用域泄漏、探针不就绪、数据不一致或迁移失败即停止放量；恢复旧路由、兼容配置和上次工作镜像。数据库已变更时由 DBA 按验证过的兼容/恢复方案处理，恢复后重新核对文件哈希、权限、回执和工作区。 / Capture the starting manifests and a tested DB/NAS recovery point. If verification fails, stop rollout, restore the known-good compatible set, then recheck permissions, receipts and files. Schema or storage restoration requires its own approval.

**本轮边界 / Run scope.** `PRODUCTION_RELEASE=NOT_GRANTED`, `PRODUCTION_DEPLOYED=NOT_RUN`, `LIVE=NOT_RUN`. 本轮未操作真实员工、站点数据库、存储或 BEE/ACR 资源。 / No site login, database mutation, storage operation or BEE/ACR change was performed.
