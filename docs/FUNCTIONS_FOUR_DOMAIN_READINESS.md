# Functions 四域交付准备 / Functions four-domain delivery readiness

**BLOCKED** · P1/P4 共 337 个包和 P2 的完整 Python/系统包集合已核验。P2 独立运行候选已提交，P2 和 P4-only 已通过本地镜像验证。P1/P4 组合目标及公司双运行单元适配仍是阻断项。 / All 337 P1/P4 inputs and the complete P2 Python and OS package set were verified. The P2 runtime candidate is committed. Local P2 and P4-only image checks passed. The P1/P4 pilot and company two-unit integration remain blocked.

| 身份 / Identity | 固定值 / Pinned value |
| --- | --- |
| GitHub SOURCE_SHA | `0de3a759a31194307e445543cdf1eaebce6414bd` |
| SOURCE_TREE_ID (`functions/`) | `a70833ef4c625ab878b2a8dd3074aaea035b6541` |
| TARGET_BASE_SHA | `9506c48e2dbac039004bf4e59f1264b1b16a88e3` |
| DELIVERY_SHA（已冻结 / frozen） | `32ebda0b277c7e8eab72092769f0f18d36bcf27d` |
| 新候选 / Child candidate | `4f9c65c93fd3668172f42200864637f0af13fa5c` · `codex/functions-four-domain-delivery` |

子提交链 / Candidate chain: `32ebda0` → `812dcab0c7c2574788750e59139fe640e2fac44c` → `4f9c65c93fd3668172f42200864637f0af13fa5c`.

**运行选择 / Runtime decision.** 选择方案 B。一个 Functions 交付目标内，P1/P4 及按需启用的 P3 继续运行在既有 Alpine/musl + Python 3.12 镜像，P2 使用独立 Debian/glibc + Python 3.13 镜像及端口 8766。相比在方案 A 的一个文件系统内维护两套运行环境，此设计沿用原构建和回滚方式，可独立健康检查并避免混装原生库。公司交付要核实同一发布目标能否绑定两份完整摘要、执行各自探针及保留只读挂载。 / Choose B. One Functions delivery target uses the current Alpine/musl Python 3.12 unit for P1/P4 and opt-in P3, plus a Debian/glibc Python 3.13 unit for P2 on port 8766. Compared with maintaining both runtime environments in a single image, separate images preserve the existing pilot build and rollback path, allow independent health checks, and avoid mixing native ABIs. The actual company deployment template must support two digest-pinned units, independent probes and read-only mounts before activation.

- **路径 / Paths.** 新增 `Dockerfile.p2`、`Dockerfile.p2.dockerignore`、`delivery/p2/run.py`、`delivery/p2/smoke.py`、`delivery/p2/runtime.SHA256SUMS`，修改 `docs/CHANGELOG.md`。 `master` 的原 Jenkins 入口、`p4-only` 的原发布路径、仅本地验证的 `sit-pilots` 和原只读挂载保持原样。 / Added the five named build/runtime files and updated the changelog. The company master baseline, P4-only publication entry, validation-only pilot target and read-only mounts remain intact. [Exact child delta](review-evidence/component-remediation/functions.patch)
- **P1/P4.** 用现有校验器重新验证 29 + 306 + 2 项的完整 SHA256。固定 Alpine 镜像 `sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73`。本地 BuildKit 读取 `p4_runtime`、`p1_runtime`、`p1_base_compat`，通过哈希、Alpine 签名和兼容 APK 校验，安装时遇到 Windows Docker 存储只读。P4-only 独立重建、只读配置挂载、健康 200、P3 默认关闭返回 404 和正常关停日志均已核验。P1/P4 组合镜像的最终健康与退出待验证。 / All 337 entries were verified again. The pinned local build read the three named contexts and passed hashes, Alpine signatures and compatibility package checks before local Docker storage became read-only. P4-only built and started using a read-only synthetic configuration. It returned HTTP 200 for health and 404 for disabled P3, then logged orderly shutdown. The combined P1/P4 image did not complete final startup and exit checks.
- **P2.** Debian amd64 基础摘要 `sha256:1284ed9f6807edb3fb05db99bce501971395b964ea445bc6d19d4eb5712ffeb6`。52 个 wheel（含 CPU Torch 2.11.0）和 2 个签名源的 Debian 包有完整 SHA256，清单摘要 `f4d4d43eb781af94ac00ee8729f8eede9ced80b577d296eb4d375a1b7a30cdc4`。构建仅使用只读包上下文，离线执行全部验证和安装。22 个 UI 文件已通过装配校验。串行重跑完成离线安装、pip check 和 CPU 依赖导入。首个镜像启动报模块找不到，已沿用原入口脚本修复并加构建时回归门禁。修正镜像无网络构建及导出通过，缺 Core 配置时拒绝启动，合成配置下健康和正常退出通过。镜像索引为 `sha256:73af1c909208ea55a4d51f7265b8e24bcb367b3c3ccc464b0199b30a826ae162`，标签记录的是固定 GitHub 源码 SHA；尚无公司制品。Core 缺失时启动入口拒绝执行；该域需独立可写数据目录。实际模型权重、向量索引、DAM 与企业授权配置待批准和验证。 / The Debian amd64/Python 3.13 dependency closure includes 52 wheels and two Debian packages. Read-only named inputs, package checking and application installation run without network. All 22 UI files assembled. A serial retry passed offline install, pip check and CPU imports. The first image exposed a launcher import error. The corrected image reuses the existing entry script and now gates the build on a networkless startup and shutdown check. It exported successfully and passed missing-Core rejection, startup with synthetic configuration, health and graceful exit. The image index above is local and its source label points to the pinned GitHub SHA. A separate writable P2 data directory is required. Actual model weights, indexes, DAM and company authorization remain pending.
- **P3.** 默认为关闭；启用时必须提供 `OPS_FUNCTIONS_P3_PREVIEW=1`、`OPS_P3_CORE_ORIGIN` 和 `OPS_P3_PUBLIC_ORIGIN`。19 项累计离线输入、P3 与监听器测试通过，P2 已有 Core 权限测试 7/7。P3 在本地代理经真实预览逻辑验证了匿名、Origin、CSRF、品牌和应用权限边界，预览返回零次写入。 / Defaults off. Opt-in requires both Core and public origins. Nineteen Functions component tests and seven P2 Core authorization tests passed. The local proxy exercised the authentic P3 preview logic, including refusals and zero writes.
- **公司构建条件 / Company build conditions.** 历史 BEE #23 有固定 Alpine 镜像引用。Windows Docker 29.8.1、BuildKit 0.33.0、Buildx 0.37.1 已读取；本轮本机验证了命名上下文和只读构建输入。当前 BEE 宿主 Python ≥3.11、Docker/BuildKit/Buildx 版本、三个试点和三个 P2 命名上下文、两份固定基座可用性、离线包和部署只读挂载均为 UNKNOWN。 / Historical BEE #23 references the pinned Alpine image. Local Windows tool versions and context features were observed. Effective BEE host Python, Docker/BuildKit/Buildx versions, named-context support, both base digests, offline input access and deployment bind capability remain unknown.
- **回滚 / Rollback.** 先恢复上一组已验证的完整镜像摘要、配置和只读挂载，再按原职责分别探测服务。P2 未启用时应移除 Portal P2 上游，使入口返回 503。P3 保持默认关闭。业务数据或模型盘不随代码回退覆盖。 / Restore the previously verified image digests, settings and read-only mounts together. Disable the P2 upstream when reverting to the pilot-only topology, keep P3 opt-in, and preserve existing data and model volumes.

从固定源码及 Portal 候选检出目录提供 P2 输入。以下命令在 Functions 公司候选根目录运行，仅生成本地镜像。 / Supply inputs from pinned source and Portal candidate checkouts. Run the following from the Functions candidate root to build a local image.

```powershell
$revision = git rev-parse HEAD
docker build --platform linux/amd64 --pull=false --network=none -f Dockerfile.p2 `
  --build-arg "SOURCE_REVISION=$revision" `
  --build-context "p2_source=$p2Source" --build-context "p2_ui=$p2Ui" `
  --build-context "p2_runtime=$p2Bundle" -t "ops-functions-p2-local:$revision" .
```

`$p2Source` 指向固定 GitHub 源的 `functions/p2-image/backend`，`$p2Ui` 指向 Portal 子提交中的 `modules/p2-image`，`$p2Bundle` 包含已核验的 `debs/` 与 `wheels/`。 / These variables point to the pinned GitHub P2 backend, Portal child workbench source, and verified package bundle, respectively.

## 第二轮 / Round 2

**BLOCKED。** 最终公司候选仍为 `4f9c65c93fd3668172f42200864637f0af13fa5c`，无代码路径变更。 / The final company candidate remains the SHA above. No code paths changed in this round.

- **本机故障 / Local blocker.** Docker Desktop 后台进程存在，Docker Engine 和 Buildx builder 查询超时。本机 Buildx 客户端为 0.37.1。Docker 数据 VHDX 位于 C 盘并约为 32.2 GB，检查期间 C 盘只余约 110–334 MB，D 盘约 38 GB。WSL 挂载表有 `rw`，实际构建存储可写性因 daemon 无响应为 UNKNOWN。历史本机日志已出现只读与 I/O 失败，现有证据支持存储空间不足是首要阻塞；未确认文件系统内部损坏。未删除、清理或移动 Docker 全局数据。 / Desktop processes existed while Engine and builder requests timed out. The Buildx client reported 0.37.1. The 32.2 GB Docker VHDX resides on C:, with roughly 110–334 MB free during inspection and about 38 GB free on D:. WSL lists the mount as rw, but daemon-side writeability is unknown. Prior read-only and I/O failures plus low free space block a safe build; internal corruption was not established. Global Docker data was not removed or relocated.
- **本轮验收 / Verification.** 重新验证 P1/P4 的 337 个包和 P2 的 54 个包，19 项 Functions 本地测试通过。P2 与 P4-only 的独立镜像证据来自第一轮。P1/P4 组合构建、双运行单元实启、故障隔离和组合回退本轮未运行。 / Reverified the 337 shared inputs, the 54 P2 inputs and 19 local Functions checks. The independent P2 and P4-only image evidence is from Round 1. The combined build, simultaneous launch, failure isolation and pair rollback did not run this round.
- **独立复审和 BEE / Independent review and BEE.** 组合镜像现有健康检查只覆盖 P4。双运行单元验收还需独立检查 P1、P4、P2，并以两个固定摘要连同挂载与配置做一次切回演练。公司模板对多镜像、独立探针与生命周期、只读挂载和组合回滚的能力为 UNKNOWN。 / The current combined image's Docker health probe covers P4. Pair acceptance also requires distinct P1, P4 and P2 probes, failure injection and rollback of two pinned digests with their configuration and mounts. Company template support remains unknown for multiple images, independent probes and lifecycle, read-only mounts, and pair rollback.
