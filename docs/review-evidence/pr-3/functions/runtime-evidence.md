# Functions 运行条件与基础镜像证据 / Functions build prerequisites and base-image evidence

审核代码 `913271b2e61e473ad2a5b022165a04005a35e446`，公司原提交 `9506c48e2dbac039004bf4e59f1264b1b16a88e3`，本地候选 `32ebda0b277c7e8eab72092769f0f18d36bcf27d`。 / Code baseline, original company revision and delivery candidate are pinned above.

## 基础镜像 / Base image

原公司 `Dockerfile` 首行指定 `ic-harbor.baozun.com/ic/base-norm:3.22.1@sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73`。候选要求显式给出 `FUNCTIONS_BASE_IMAGE`，驱动及 Dockerfile 均核对 digest。 / Use the full historical corporate reference; the candidate requires an explicit reference and pins the content digest.

| 范围 / Scope | 只读证据和结论 / Read-only evidence and conclusion |
| --- | --- |
| 历史 BEE / Prior BEE | 读取既有 `bee build logs --build-id 1347187`。成功构建 #23（原公司 SHA）的日志中有三处精确引用，包括 metadata 和 FROM，证明该次执行可用。 / Three exact references, including metadata resolution and FROM, in the previous successful P4 build. |
| 历史本地 / Prior local | 原存档 `staging/functions/docker-sit-pilots-offline-compat.log`（SHA256 `a496b09a41dd9cc2d8880e19b3505f8a661f16ea902effeabae9869f47a2a6b1`）记录同一完整引用，并完成本地 `sit-pilots-35e3882` 镜像导出。 / Historical local pilot log identifies the pinned base and completed export. |
| 当前镜像仓 / Registry now | 从 Windows 对固定 manifest 发一次无凭据 HTTPS HEAD，结果为 HTTP 401；已停止。镜像仓当前返回鉴权要求，manifest 存在性及 BEE 服务身份读取权限为 UNKNOWN。 / An anonymous HEAD required authentication. Current manifest presence and BEE access are unknown. |
| 当前 Windows / Windows now | 本地 `desktop-linux` 指向的 Docker named pipe 不存在，当前缓存 UNKNOWN。未启动 Docker 或拉取镜像。 / The configured engine pipe was absent. Local cache availability is unknown. |
| 当前 BEE / BEE now | BEE 节点当前缓存、基础镜像解析、构建器及挂载可读性均 UNKNOWN。此次仅回读历史日志。 / The current BEE worker cache, resolver, builder and daemon-side mount access remain unverified. |

## 构建接口 / Build interfaces

| 阶段 / Target | 来源与用途 / Inputs and use |
| --- | --- |
| 两个 target / Both | 默认 `.` 为公司仓根，提供 Dockerfile、版本化代码、入口及校验清单；`BASE_IMAGE` 为固定镜像参数。命名上下文 `p4_runtime` 从 `P4_RUNTIME_DIR` 或 `delivery/p4/runtime` 读取，供 `COPY --from=p4_runtime` 取 APK 和 wheel。 / Root context supplies source and manifests; the pinned base is a build argument. The named P4 context supplies package bytes. |
| `p4-only` | P4 清单含 7 个 APK、22 个 wheel，目标保留原 P4 发布路径。 / The P4 target consumes the verified 29-entry P4 inventory. |
| `sit-pilots` | 另需 `p1_runtime`（来自 `P1_RUNTIME_DIR`，306 项）和 `p1_base_compat`（来自 `P1_BASE_COMPAT_DIR`，2 项）。前者经 `COPY --from=p1_runtime` 进入内部 `p1-dependency-inputs` 阶段，再参与只读 RUN bind；后者直接参与 RUN bind。试点使用本地验证标签。 / Both additional contexts are required for P1/P4, with the P1 dependency stage and compatibility bundle mounted at build time. |

构建宿主须能执行 Bash 和 `python3` 3.11+；离线校验器调用 `hashlib.file_digest`。本机 Python 3.12.10。容器 P4 输入固定 Alpine `python3-3.12.16-r0.apk`，与宿主预检版本分别验收。 / Host Python runs the verifier. The image uses its own pinned Alpine Python package. [Python 文件摘要接口 / Python file hashing](https://docs.python.org/3.11/library/hashlib.html#hashlib.file_digest)

候选通过 `DOCKER_BUILDKIT=1 docker build` 调用，Dockerfile 未指定外部 syntax frontend。要求 Linux 构建端支持本地命名上下文、跨阶段 COPY、RUN bind、RUN network=none，CLI 能转发 `--build-context` 且产物能由同一 daemon 做本地 image inspect/run。上游 Buildx 0.8.0 起提供命名上下文，要求 Dockerfile frontend 1.4+；上游 BuildKit 0.10.0 内置 frontend 1.4.0，可作为功能基线。兼容发行版按实际能力认定。本地 Buildx CLI 回读 v0.37.1；BEE 的 CLI、BuildKit、frontend 和 Python 实际版本均 UNKNOWN。daemon 须看得到 Job 工作区的只读配置挂载。`--pull=false` 和 RUN 网络隔离不会证明 FROM 能离线解析。 / Verify effective Linux builder capabilities, image loading and daemon-side bind access. The local client version and feature introduction releases do not establish BEE compatibility or offline resolution. [Buildx v0.8.0](https://github.com/docker/buildx/releases/tag/v0.8.0) · [BuildKit v0.10.0](https://github.com/moby/buildkit/releases/tag/v0.10.0)