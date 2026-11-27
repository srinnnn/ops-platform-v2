# 三个部署目标构建矩阵 / Three-target build matrix

**PARTIAL** · `OPS_PLATFORM_V2_POST_MERGE_STABILIZATION_V1`

本表从正式入口反查源码，并在 Windows 上运行本地等价检查。合并源码为 `9eb7f29127a1483a928f66dc8ef6a37520a6f1f1`，其 Git tree 与原合成验收源码 `f914a1251eb21a45e20f68f085b460f2886f86ad` 均为 `0462953b2350d12d04ea06d8db8fe0867c138a66`（`git rev-parse <commit>^{tree}`）。以下 Jenkins 路径修正属于本 PR。 / Local results use merged application sources; the Jenkins working-directory corrections are changes in this PR. Cloud publishing, registry readback and deployment were not executed.

| 目标 / Target | 正式入口、构建上下文 / Entry and context | 实际结果 / Evidence | 仍需 / Outstanding |
| --- | --- | --- | --- |
| Frontend | `frontend/Jenkinsfile` 从仓根运行；工具和 Docker 上下文在 `frontend/`，包和锁在 `frontend/frontend/`。Node 24、pnpm 11.19.0 生成静态资源，`frontend/Dockerfile` 复制 Nginx 配置、入口和 dist。 / Build static assets before building the company Nginx runtime. | 冻结锁离线安装 124 包，类型检查通过，33 文件 287 测试通过，P2 10 项通过，生成 22 个静态文件。 / Offline install, typecheck, suites, build and archive succeeded. | 公司节点、批准的 digest 型 `PORTAL_NGINX_IMAGE`、`PORTAL_IMAGE_REPOSITORY` 和镜像回读。发布脚本只接受 `build/portal-bee-static-build`。 / Company node, approved base and registry, branch selection and registry digest. |
| Backend | `backend/Jenkinsfile` 的打包 stage 在 `backend/` 选择 GVM、Go 1.26.x，再调用 `scripts/build-bee.sh`、`Dockerfile`。编译 ops-core、rebuild-toolkit，展开受控 config，组装 toolkit。 / Linux/amd64 host compilation and packaged toolkit/config on the company node. | Go 1.26.2 离线模块校验、全包测试、vet 和 Linux 二进制编译通过；发布脚本离线模拟测试 35 项运行、1 项跳过。 / Offline source build, vet and isolated publisher fixtures passed. | `backend/config/bee-sit.json`、工具包 ZIP 与分片由受控渠道提供；基础镜像、GVM、ACR 权限和 build/pull 摘要待实证。 / Controlled build inputs and registry readback outstanding. |
| Functions | `functions/Dockerfile`，上下文 `functions/`，默认 `p4-only`，显式 `sit-pilots` 加入 P1。两个目标的 8080 健康路径为 `/api/health`。 / Formal Alpine offline targets; the integration Dockerfile is a separate build. | 检查正式阶段、依赖包清单、独立 Python 环境及共享监听器。 / Source and dependency checks are recorded in [Functions readiness](FUNCTIONS_PRODUCTION_IMAGE_READINESS.md). | 正式四域镜像和 ACR 摘要待验证。选择 `sit-pilots` 不会自动得到完整四域镜像。 / The P1 pilot option alone does not deliver the four-domain production candidate. |

## 入口与环境 / Entry and environment

- **Portal** — `frontend/deploy/ops-portal` 和 `core-sit.location` 在 `ENV_ORIGIN=sit` 时使用 `CORE_SIT_SERVICE`、`PORTAL_SIT_SERVER_NAME`，可选 `P4_SIT_SERVICE`。正式配置存在 `/api/core/`、`/api/p4/`、`/p1/` 及 Core workspace 上传限额；8080 的 `/customize_health` 仅证实静态服务。P3 `/api/p3/v1/`、P2 `/workbench/p2/` 可在 `frontend/deploy/portal-local` 检查；正式模板没有对应挂载。P2 可能落到 SPA fallback，HTTP 200 本身不能验收。 / Verify each protected upstream, status, content and employee scope at the approved SIT origin. Local routes and loopback TLS are acceptance-only.
- **Core** — `backend/go.mod` 固定 SQLite、MySQL、pgx/PostgreSQL 和 OIDC 依赖。`backend/internal/core/migrations.go`、`auditing.go`、`operation_receipt_write.go`、`backend/internal/uacpreflight/` 和 `backend/docs/DATABASE.md` 保留显式迁移、权限审计和回执规则。正式入口为 `bee-start`、配置 `/etc/ops-core/config.json`、端口 8000；运行时凭据由部署现场提供。 / Migrate each approved isolated engine explicitly. The native unit suite does not exercise a real identity provider or confirm connectivity to the target database.
- **BEE** — `backend/Jenkinsfile` 实际打包阶段直接调用 docker build/push/pull；独立的 `backend/scripts/publish-bee-image.sh` 另有 tag 冲突和 digest 回读流程。不能用后者的 fixture 代替 Jenkins 实际运行。Backend 的 testing/ci 分支仍引用继承的 Maven/POM 阶段。 / An ops-controlled company job must validate the selected branch, script path, actual Go packaging stage, pre-existing tag policy and digest readback. GitLab's root verification workflow does not publish these images.
- **构建入口修复 / Build fixes** — 基线 Jenkins 相对路径指向原单仓根；从统一仓根执行时找不到工具或 go.mod。本 PR 校正 Portal 的工具、包、归档、镜像脚本路径及 Core 打包目录，取消 Core 打包前按应用标签强制清理共享节点镜像。未变更任何服务契约。 / The patch scopes packaging to the correct module and removes broad node image deletion. Jenkins controller/ACR execution remains external.

## 实测命令 / Reproduction

Core 的 `backend/scripts/build-bee.sh` 在编译前检查整个工作树干净。`git check-ignore -v` 确认受控 `backend/config/bee-sit.json` 被忽略，示例 ZIP/分片路径未命中忽略规则。在源码检出中预先展开这些二进制会触发干净检查。SIT 构建需用经批准且校验通过的配置运行主机编译，再把校验过的受控制品装配到隔离的 Docker 构建上下文，按 `backend/.dockerignore` 白名单复核，记录输入指纹。仓内流水线尚无自动获取这些制品的步骤。 / The host compiler requires a clean checkout. Provision the approved ignored profile for compilation and stage verified controlled toolkit assets in the separate packaging context afterwards. The inherited Jenkins stage does not automate that handoff.

命令从所示目录执行。Go 使用 `GOTOOLCHAIN=local GOWORK=off GOPROXY=off`；Windows 发布 fixture 显式指定 `BASH_TEST_EXECUTABLE` 为 Git Bash。 / Commands ran from the indicated directories. The default Windows Bash launcher failed in the POSIX fixture suite; the explicit Git Bash run below is the successful check.

| 目录 / Directory | 命令 / Command | 结果 / Result |
| --- | --- | --- |
| `frontend/frontend` | `pnpm install --offline --frozen-lockfile`, `pnpm typecheck`, `pnpm test --maxWorkers=2`, `pnpm build` | 124 reused, 287 passed; `dist/index.html` SHA256 `d9f7805659080c6958c6acbaf7106f2ba687f4b3a9f26d759a94a9388f296dfd`. |
| 仓根 / root | `node --test frontend/modules/p2-image/tests/test_core_csrf.cjs` | 10 passed. |
| 仓根 / root | 从修正后的 `frontend/Jenkinsfile` 提取 `Archive this build` 的 Bash，使用干净基线和本次 dist，设置 `BUILD_NUMBER=1`、`GIT_COMMIT=9eb7f29127a1483a928f66dc8ef6a37520a6f1f1` 执行 / Run the archive stage shell with those inputs. | `sha256sum -c ops-portal.sha256` passed both archives. VM tar SHA256 `c30f29e5fc1eb686ed3561163adba4aca5b00bd491c6cefed90ed326fbf7b273`; Docker context tar `dce1cdd8dd28db1152ab3919cab69ccdac4016dd9499d802c7b9e29031bb77b8`. |
| `backend` | `go mod verify`, `go test -mod=readonly -count=1 -timeout=10m ./...`, `go vet -mod=readonly ./...` | All modules verified; all package checks passed. |
| `backend` | `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 go build -mod=readonly -tags timetzdata -trimpath -buildvcs=false -ldflags "-X main.sourceCommit=9eb7f29127a1483a928f66dc8ef6a37520a6f1f1" -o dist/v2-local/ops-core ./cmd/core` | Linux binary SHA256 `0b372b3deb05872a9a9933ab13ddab869e5517baa6156e6f3e9a426ddb242152`. |
| `backend` | `go test -count=1 -v -run '^TestDatabasePortabilityIntegration$' ./internal/core` | mysql, postgres: **SKIP**, approved isolated DB configs absent. See `scripts/validate_database_portability.ps1`. |
| 仓根 / root | `py -3 -X utf8 -B -m unittest discover -s backend/scripts -p 'test_*.py'` | Git Bash: 35 run, 1 skipped, OK. No real registry. |
| 仓根 / root | `git ls-files backend/config/bee-sit.json`; `git ls-files backend/delivery/core-release` | No controlled profile and no ZIP or numbered ZIP shards in tracked source. See `backend/Dockerfile` COPY and SHA256 checks. |

[原联合运行 / Original integration job](https://github.com/srinnnn/ops-platform-v2/actions/runs/45926064342/job/140267585294) 的运行镜像配置摘要分别为 Portal `sha256:5cf311eee9cf9f50148e44ef03f3f691727e6dbfdc4ba6a7555ebb7933f4aee1`、Core `sha256:6664289f74294bdc8e3962af5ddb1e10927dc779f616e1a091e9c08c82e09d3f`、Functions `sha256:4e9c8ffde0a27916a94b4d737b9255c7d0f02cdfb074d821582b5e07ecc5e04a`。它们绑定原验收 SHA。正式 BEE/ACR 镜像的仓库摘要仍待回读。 / These runtime image configuration digests refer to the earlier integration SHA. Each formal registry manifest digest requires an actual approved build and registry readback.
