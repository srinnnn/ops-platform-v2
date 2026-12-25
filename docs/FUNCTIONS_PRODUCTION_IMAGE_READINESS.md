# Functions 正式镜像准备 / Formal Functions image readiness

以下离线清单、构建命令和实测数字仅适用于原基线。原始脚本与样例按[当时的构建目录](https://github.com/srinnnn/ops-platform-v2/tree/329ee18c0d16945e4b0105d66e4603af0723a1ff/functions)回查。当前入口见[本机核对](../functions/docs/V2_LOCAL_VERIFICATION.md)。 / The manifests, commands and observations below apply only to the original baseline. Follow the linked local guide for this candidate.

**PARTIAL** · `OPS_PLATFORM_V2_POST_MERGE_STABILIZATION_V1` · Baseline `9eb7f29127a1483a928f66dc8ef6a37520a6f1f1`. 已核验试点离线包。四域正式候选、BEE 构建及 ACR 摘要仍待验证。 / Pilot package bytes verified. Four-domain release candidate, BEE build and ACR digest remain pending.

## 构建与运行入口 / Build and runtime

| 来源 / Source (repository-relative) | 核对结果 / Finding |
| --- | --- |
| `functions/Dockerfile`, `functions/delivery/p4/container-entrypoint.sh` | 旧试点目标增加独立进程和运行环境，详见[基线构建说明](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/docs/FUNCTIONS_PRODUCTION_IMAGE_READINESS.md#L9)。公共候选仅保留 [P4 本机目标](../functions/delivery/p4/README.md)。 / The pilot build belongs to the historical baseline. Only the local P4 target remains in the public candidate. |
| `functions/functions_listener.py`, `functions/p4/cli.py`, `functions/p4/sit_container.py` | P3 预览随共享监听器打包，显式配置才开放。P4 健康检查读取 `/api/health`；P1 在启用日报时单独启动。 / P3 is opt-in. The inherited P4 HTTP health probe covers its listener. SIT must separately probe each enabled domain, including P1 and P3. |
| `functions/p2-image/backend/Dockerfile`, `requirements-web.txt`, `requirements.txt` in that directory | P2 现有独立配方使用 Debian、在线 apt/pip，完整模式含 CPU Torch / 模型依赖。Web 小包只有五个直接固定版本，缺 ABI 对应的传递依赖哈希闭包。正式 Functions target 尚未装配 P2 或其 Portal 素材。 / Standalone P2 uses Debian and online package indexes. Neither the small web stack nor full ML stack supplies an approved wheel closure for the formal Alpine image. The formal target has no P2 worker or UI assembly. |
| `functions/Dockerfile.integration`, `functions/delivery/integration/run.py`, `seed_p2.py` in the same directory | 验收用 Debian digest、在线 apt 与 PyPI、验收 CA、合成品牌与数据、三个隔离环境。系统作业 140267585294 的 Functions 镜像配置摘要为 `sha256:4e9c8ffde0a27916a94b4d737b9255c7d0f02cdfb074d821582b5e07ecc5e04a`。 / This is the synthetic system-test image for `f914a1251eb21a45e20f68f085b460f2886f86ad`. The formal registry manifest digest is unknown. [System run](https://github.com/srinnnn/ops-platform-v2/actions/runs/45926064342/job/140267585294) |

复现入口检查 / Reproduce stage and command inspection:

```sh
git show 9eb7f29127a1483a928f66dc8ef6a37520a6f1f1:functions/Dockerfile
git grep -n -e 'P3_PREVIEW' -e '8002' -e '8766' 9eb7f29 -- functions/functions_listener.py functions/p4/sit_container.py functions/delivery/integration/run.py
```

## 离线依赖 / Offline inputs

从原试点受控制品目录读取包；未将二进制、公司访问地址或凭据提交到仓库。 / Set the three variables to read-only directories from the approved artifact channel. From repository root, Python ≥3.11:

```sh
python -B functions/scripts/verify-offline-inputs.py \
  --p4-runtime "$P4_RUNTIME_DIR" --p1-runtime "$P1_RUNTIME_DIR" \
  --p1-base-compat "$P1_BASE_COMPAT_DIR"
```

| 清单 / Tracked manifest | 实际读回 / Observed package verification |
| --- | --- |
| `functions/delivery/p4/runtime/SHA256SUMS` | 7 APK + 22 wheel，29/29；manifest SHA256 `9c23fe4445065f11dd13de9bd9f22d310571e6baf1b009cf86da0b6fc3f654b9`. |
| `functions/delivery/p1/runtime.SHA256SUMS` | 283 APK + 23 wheel，306/306；manifest SHA256 `89bbf616f2d55b254aa22d9d87fc7a230cc6e5cd17743437e2d3b21b9e965ba1`. |
| `functions/delivery/p1/base-compat.SHA256SUMS` | 2/2 APK；与基线 Dockerfile 的 BusyBox、curl 伴随包 SHA256 相同。 / Same two pins as the baseline Dockerfile. |

`functions/delivery/p1/prepare-runtime.sh` 在批准的 Alpine 3.22 x86_64/Python 3.12 制品准备环境可按锁重建 P1 包集，使用 `fetch-apks.py` 核对 SHA256、`apk verify` 验证签名、`file-runtime.lock` 的 `--require-hashes --no-deps` 获取 wheel。当前调整支持从受控 P4 目录取 bootstrap pip wheel，并以仓内 P4 清单校验。P4 由受控渠道按清单交付。 / Acquire P4 via the controlled artifact channel. Build P1 using the pinned preparation script in a separate connected preparation environment; export its verified bundle to the offline build environment. Host byte verification covers all 337 pinned entries. Alpine signature, `pip check` and UNO import checks execute inside the actual image builder.

## 本分支修复与验证 / Branch changes and checks

- 基线 `functions/Dockerfile` 拷入 `delivery/p4/ci.json`，未选 profile 时默认使用 `local_synthetic`。本分支从正式层移除该 COPY，空配置退出。已有 SIT profile 和显式 `--config` 保留。离线冒烟可从容器外只读挂载测试配置。 / Removed the embedded synthetic profile and implicit fallback. Tests may explicitly mount their configuration.
- `functions/Dockerfile` 先比对全部 P1 依赖，再开始安装兼容包；校验 40 位源码 SHA。正式配方显式选择业务模块与配置，`functions/.dockerignore` 限定 P1 源码和静态资源。使用干净 Git checkout 构建。 / Verify all P1 bytes before installation. Build only from the clean source and approved named contexts. Production payload inspection against the finished image, including all image layers, remains pending; check for test identities, databases, temporary credentials and generated fixtures before promotion.
- `python -B -m unittest discover -s functions/tests -p test_offline_inputs.py` 通过 4 项，含正确、缺件、多件和损坏输入。 / Four tests passed covering success, missing, extra and modified files. `bash functions/delivery/p4/container-entrypoint.sh` 在清空 profile、无参数时退出 1；`ENV_ORIGIN=wrong OPS_P4_CONTAINER_PROFILE=first-pilots-shanghai-sit bash functions/delivery/p4/container-entrypoint.sh` 退出 1。 / Both misconfigured launches were rejected before starting Python.
- `python -B scripts/check_boundaries.py` 通过三个构建上下文及 259 个 Functions 模块静态检查。 / Static context and domain checks passed. Local Windows Docker retries remained paused after the disk incident; this task records no newly built formal image.

## SIT 前的发布工程条件 / Release engineering dependencies

旧版按[原离线构建入口](https://github.com/srinnnn/ops-platform-v2/blob/329ee18c0d16945e4b0105d66e4603af0723a1ff/functions/docs/V2_LOCAL_VERIFICATION.md)选择当时的试点目标，从受控镜像源提供固定 Alpine base digest `sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73` 及完整 `SOURCE_REVISION`。BuildKit 需支持命名上下文、绑定挂载和离线 RUN。发布工程须确认 BEE 的 amd64 builder、底座与签名信任、工件挂载、ACR 目标与授权，并记录实际构建输出及注册表摘要。 / Confirm the real BEE job supports the three named inputs, bind-mounted stages and offline execution. Record build SHA, image inventory and registry manifest digest. Running the pilot build exercises its declared domains only.

启用正式 P2 前，从已批准功能范围生成平台匹配的 P2 离线依赖及模型清单；接入已有 P2 web 入口、同源路由和独立持久化目录；用相同正式镜像验证员工授权、被拒写入的状态保持与四域健康，并检查镜像内容。其他专项候选未随该试点目标打包。 / For P2, provide the approved platform-specific wheel/model inventory, assemble its registered frontend, supply its independent data root and startup supervision, and verify the routed worker together with the other domains against the actual candidate. Other project candidates are outside this pilot image. SIT registration, credentials, employee checks and ACR access are external dependencies. Production release remains NOT_GRANTED.
