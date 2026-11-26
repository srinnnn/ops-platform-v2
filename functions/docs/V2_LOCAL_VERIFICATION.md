# Functions 本地验证与离线构建 / Local Functions verification and offline builds

当前共享入口保留原 P1 碧柔日报和 P4 试点的鉴权、持久化及路由。P2 素材工作台、P3 只读预览可分别执行隔离测试，各自保有原始业务与权限边界。

The shared listener preserves the original P1 Bioré pilot and P4 application boundaries. P2 and P3 retain their own runnable verification suites.

## 无容器回归 / Regression without containers

在仓库根目录用 Python 3.12。P2 用单独环境，避免其 `multipart` 与 P4 的 `python-multipart` 混用。Linux CI 可把三组命令拆成独立作业。测试临时目录由 runner 的 TMPDIR 决定。

Run from the repository root with Python 3.12. Use separate virtual environments for the P2 and P1/P4 dependencies.

```sh
python3.12 -m venv "$RUNNER_TEMP/ops-functions-p1-p4"
p1p4="$RUNNER_TEMP/ops-functions-p1-p4/bin/python"
"$p1p4" -m pip install -r functions/requirements-ci.txt
"$p1p4" -m pip check
"$p1p4" -B functions/scripts/check-local.py p1-p4

python3.12 -m venv "$RUNNER_TEMP/ops-functions-p2"
p2="$RUNNER_TEMP/ops-functions-p2/bin/python"
"$p2" -m pip install -r functions/p2-image/backend/requirements-web.txt pytest==8.4.2
"$p2" -m pip check
"$p2" -B functions/scripts/check-local.py p2

python3.12 -B functions/scripts/check-local.py p3
```

非 CI 环境可将 `RUNNER_TEMP` 设为本机归属于本任务的临时目录。Windows 用对应 venv 的 `Scripts/python.exe`。P2 的原始装配器从 `frontend/modules/p2-image` 构建静态制品，装配目录、模拟员工帐号和数据库均在隔离临时目录。

For local use, set `RUNNER_TEMP` to a task-owned temporary directory. On Windows use each virtual environment's `Scripts/python.exe`. The P2 assembler, generated assets and test data run in a temporary copy.


目标工作树已在 Windows Python 3.12 通过 P1 12 项、P4 53 项、P2 23 项、P3 10 项。Linux CI 指令使用同一入口。 / The target worktree passed 12 P1, 53 P4, 23 P2, and 10 P3 tests on Windows Python 3.12. Linux CI uses the same entry point.

## 固定离线输入 / Pinned offline inputs

Linux/amd64 构建使用已批准的 Alpine 3.22 企业底座，通过 `FUNCTIONS_BASE_IMAGE` 传入镜像引用。验证用底座摘要为 `sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73`。凭据和实际镜像仓地址由批准的环境提供。

Supply the approved Alpine 3.22 base image through `FUNCTIONS_BASE_IMAGE`. The observed base digest is recorded above. Keep build packages in an approved artifact store.

- `p4_runtime` 提供原 29 个离线 APK/wheel，清单见 [P4 SHA256SUMS](../delivery/p4/runtime/SHA256SUMS)。 / Supplies the original 29 P4 packages and wheels.
- `p1_runtime` 提供原 306 个固定输入，清单见 [P1 runtime.SHA256SUMS](../delivery/p1/runtime.SHA256SUMS)。 / Supplies the 306 pinned P1 inputs.
- `p1_base_compat` 提供 `busybox-extras-1.37.0-r20.apk`、`curl-8.14.1-r4.apk`，与原 P1 锁中对应的 BusyBox 和 libcurl 对齐。Dockerfile 核验这两个包的 SHA256 和 Alpine 签名。 / Supplies the two signed base-runtime companions, with hashes pinned in the Dockerfile.

```sh
docker build --pull=false --network=none --target p4-only \
  --build-arg "BASE_IMAGE=$FUNCTIONS_BASE_IMAGE" \
  --build-arg "SOURCE_REVISION=$(git rev-parse HEAD)" \
  --build-context "p4_runtime=$P4_RUNTIME_DIR" \
  -t ops-platform-v2-functions:local functions

docker build --pull=false --network=none --target sit-pilots \
  --build-arg "BASE_IMAGE=$FUNCTIONS_BASE_IMAGE" \
  --build-arg "SOURCE_REVISION=$(git rev-parse HEAD)" \
  --build-context "p4_runtime=$P4_RUNTIME_DIR" \
  --build-context "p1_runtime=$P1_RUNTIME_DIR" \
  --build-context "p1_base_compat=$P1_BASE_COMPAT_DIR" \
  -t ops-platform-v2-functions:pilots-local functions
```

这些命令生成本地镜像。合成 smoke 可只读挂载 [P4 模板](../delivery/p4/biore-web.example.json) 至 `/etc/ops-p4/biore-web-shanghai-sit.json`，隔离注入不同的工作负载测试值。共享入口监听容器 8080，P1 试点 worker 仅监听容器回环 8002。部署配置和正式身份仅由获准环境提供。

These commands build local images. Mount the example profile read-only for synthetic smoke tests. The shared listener uses port 8080. The P1 pilot worker uses container loopback port 8002.

## 四域组合的前置条件 / Four-domain composition prerequisites

P2 的完整候选要求 Python 3.13 Debian 及 CPU Torch、模型和同源静态装配，现有 P1/P4 依赖使用 Alpine Python 3.12。P2 Core 模式还要求 Portal 同源工作台路由、注册的品牌/应用/动作，以及成员 POST 的 Core CSRF 传递。现有 P2 HTTP 测试覆盖合成登录、原装配并单测 Core 权限适配，对应真实联合入口仍待验证。

P3 原入口为 WSGI，透过 Core 独立核验员工权限。P1/P4 listener 按 ASGI 分发。P3 可在标准库里独立验证授权拒绝及只读预览。共用容器还需适配并验证 WSGI 请求边界、请求 Origin/Cookie 以及 Core 许可，之后才启用 Portal 路由。


本地临时 WSGI 桥接通过真实回环 HTTP 验证 P4 与 P3 健康响应、匿名与错误 CSRF/Origin 拒绝、P1 权限不能进入 P3、合成 P3 view 权限只读预览返回成功。该探针不启用部署路由。 / A temporary loopback WSGI probe checked health, authorization denials and successful read-only preview. The shared deployment route remains pending.

P2 requires a verified common runtime and same-origin integration with Core permissions and CSRF. P3 requires integration of its existing WSGI preview boundary with the shared ASGI listener while preserving per-request Core checks. The independent test suites give local evidence for each domain.
