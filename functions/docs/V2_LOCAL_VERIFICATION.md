# Functions 本地验证与离线构建 / Local Functions verification and offline builds

当前共享入口保留原 P1 碧柔日报、P4 试点的鉴权、持久化及路由，并提供默认关闭的 P3 只读预览。P2 素材工作台和 P3 只读预览各有独立测试。

The shared listener preserves the original P1 Bioré pilot and P4 application boundaries and offers opt-in P3 read-only preview. P2 and P3 retain their own verification suites.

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

初次接入时在 Windows Python 3.12 通过 P1 碧柔 12 项、P1 ANF/HCO 4 项、P4 53 项、共用 P3 5 项和独立 P3 10 项。此前独立 P2 回归通过 23 项。Linux CI 可运行同一组入口。

The initial integration on Windows Python 3.12 passed 12 P1 Bioré, 4 P1 ANF/HCO, 53 P4, 5 shared P3, and 10 standalone P3 tests. The earlier isolated P2 regression passed 23 tests. Linux CI can use the same entry points.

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

## 同一提交的隔离系统验收 / Same-revision isolated system acceptance

独立验收镜像使用固定的 Docker Official Python Debian 镜像、公共 PyPI 和 Debian 依赖。Functions 本身是独立上下文，P2 UI 由已登记的 Portal 源码通过命名上下文送入原装配器。镜像包含三个虚拟环境，分别服务共用入口、原 P1 碧柔 worker 和 P2 工作台。构建时运行已有 Calc/UNO 合成公式读回。

The acceptance image uses a digest-pinned Docker Official Python Debian base, public PyPI and Debian dependencies. The Functions context uses the existing P2 assembler with the tracked Portal UI supplied as a named context. Separate virtual environments run the shared listener, the original P1 Bioré worker, and the P2 workbench. The build runs the existing Calc/UNO synthetic formula readback.

```sh
docker build --build-context p2_ui=frontend/modules/p2-image \
  --build-arg "SOURCE_REVISION=$(git rev-parse HEAD)" \
  -f functions/Dockerfile.integration -t "$functions_image" functions

docker run -d --name "$functions_container" --network "container:$core_container" \
  --env-file "$functions_env" \
  --mount "type=bind,src=$acceptance_ca,dst=/run/ops-integration/ca.pem,readonly" \
  "$functions_image"

docker exec "$functions_container" python /app/delivery/integration/run.py --health
```

`functions_env` 由 Core 的隔离系统夹具生成，只提供合成的范围配置和三项独立工作负载凭据。`acceptance_ca` 是 Portal 验收 HTTPS 的公有证书信任文件，挂载到 Functions 后用于正常证书校验。Core 监听 `127.0.0.1:8000`。同一命名空间内共用 Functions 监听 `127.0.0.1:8080`，P1 worker 监听 `127.0.0.1:8002`，P2 监听 `127.0.0.1:8766`。Portal 转发主站的 P1、P3、P4 及 `/workbench/p2/`，公共 Origin 为 `https://localhost:18443`。P4 通过该 TLS 路径访问真实 Core。运行时日志使用 `docker logs "$functions_container"`。

The isolated Core fixture generates `functions_env` with synthetic scope configuration and three distinct workload credentials. `acceptance_ca` is the public trust file for Portal's acceptance certificate. Core listens at `127.0.0.1:8000`, the shared Functions listener at `127.0.0.1:8080`, P1 at `127.0.0.1:8002`, and P2 at `127.0.0.1:8766` in the same network namespace. Portal serves the single HTTPS origin and forwards `/workbench/p2/` to the P2 workbench. P4 reaches the actual Core through that TLS proxy. Use `docker logs "$functions_container"` for launcher and application logs.

验收工作台使用临时目录中的两个合成 Excel 货盘。P2 `requirements-web.txt` 覆盖工作台、权限及本地表格链路。模型、公司 DAM、真实登录和门店业务不纳入该镜像的验收。

The acceptance workbench creates two synthetic Excel boards in temporary storage. P2 uses `requirements-web.txt` for the workbench, authorization, and local spreadsheet operations. ML, company DAM, live employee login, and store operations are outside this acceptance scope.

## P3 共用入口 / Shared P3 listener

装好上文的 P1/P4 依赖后，在 `functions` 目录运行 `python -m functions_listener --config <synthetic-profile>`。本机进程默认监听回环地址。容器入口使用同一模块并监听 8080。共用入口默认对 `/api/p3/v1` 和子路径返回 404，即使已设置 Origin。获准环境须同时设定 `OPS_FUNCTIONS_P3_PREVIEW=1`、固定的 `OPS_P3_CORE_ORIGIN` 和同源的 `OPS_P3_PUBLIC_ORIGIN`。显式启用时缺少许可配置会导致启动失败。独立规则测试仍可用标准库运行。活动表格的读写、入口及权限回归在现有 `p1-p4` 共用环境运行，使用固定版本的 openpyxl、defusedxml。

After installing the P1/P4 dependencies above, run `python -m functions_listener --config <synthetic-profile>` from `functions`. The local process binds loopback by default. The container uses the same module on port 8080. The shared listener returns 404 for `/api/p3/v1` and its subpaths by default, including with the origins present. An approved environment must explicitly set `OPS_FUNCTIONS_P3_PREVIEW=1` and provide the fixed `OPS_P3_CORE_ORIGIN` and same-origin `OPS_P3_PUBLIC_ORIGIN`. Explicit enablement requires valid authorization configuration at startup. The standalone rules use the standard library. Promotion workbook and HTTP tests run with the pinned Excel and XML dependencies in the shared p1-p4 suite.

本地共用入口回归以合成 Core 权限回执验证 P4 与 P3 健康响应、匿名、错 Origin/CSRF、P1 权限拒绝及 P3 `view` 只读预览。JSON 请求须声明 `Content-Length`，上限 2 MiB。测试覆盖短读、超出声明、超限和断开。Portal 路由、目标镜像及上海 SIT 仍需在获准环境分别验证。

The local shared listener suite uses synthetic Core grants to test P4 and P3 health, authentication and authorization denials, and a successful read-only P3 preview. JSON requests require `Content-Length` and a body of at most 2 MiB. The suite covers short, oversized and disconnected streams. Verify the Portal route, candidate image, and Shanghai SIT separately in an approved environment.

## 四域组合的前置条件 / Four-domain composition prerequisites

P2 的完整候选要求 Python 3.13 Debian 及 CPU Torch、模型和同源静态装配，现有 P1/P4 依赖使用 Alpine Python 3.12。P2 Core 模式还要求 Portal 同源工作台路由、注册的品牌/应用/动作，以及成员 POST 的 Core CSRF 传递。现有 P2 HTTP 测试覆盖合成登录、原装配并单测 Core 权限适配，对应真实联合入口仍待验证。

P2 requires a verified common runtime and same-origin integration with Core permissions and CSRF. The upstream test suite covers synthetic HTTP login, native asset assembly, and Core authorization adapter behavior. The shared deployment path remains pending.

## 公司仓构建入口适配 / Corporate builder adaptation

适配对象为公司 Functions 仓的已审 master 提交 `9506c48e2dbac039004bf4e59f1264b1b16a88e3`。在本地 Windows 的独立公司仓候选分支，从公司仓根核对 `git hash-object delivery/p4/build-bee.sh` 必须为 `2312672bca5cffda5e8d380c49e0b4ead4d21391`，再对[适配补丁](../delivery/p4/company-build-adapter.patch)执行 `git apply --check <patch>`，核对通过后在本地应用。该补丁是公司文件的审核材料，不进入镜像。保留公司仓本身的 Jenkinsfile、试点输入及两镜像仓的 digest 回读。 / On a local corporate candidate checkout, verify the exact base script blob, check the patch and apply it locally. Retain the existing Jenkinsfile, pilot inputs and dual-registry verification. Put the updated verifier at the component root's `scripts/verify-offline-inputs.py` alongside the mapped Functions files.

BEE 执行条件包括 BuildKit、本机 Linux/amd64 镜像构建与 bind mount 支持、Python 3.11 及以上，以及受控的只读依赖。使用上方的 `FUNCTIONS_BASE_IMAGE`、`P4_RUNTIME_DIR`、`P1_RUNTIME_DIR`、`P1_BASE_COMPAT_DIR`。仓内若已保留 P4 包，P4 目录默认采用 `delivery/p4/runtime`。P4-only 仅验证 29 项；sit-pilots 额外验证 P1 的 306 项和 2 项兼容包。三个 SIT smoke 进程只读挂载原公司配置，首个隔离 smoke 显式挂载合成配置。运行前核对构建节点能以相同路径挂载工作目录。 / Supply approved digest-pinned base and local contexts. Verification uses Python 3.11+ before building. All SIT-profile smoke containers need the corporate profile mounted read-only, including the first-pilots paths; the isolated test uses a separately mounted synthetic fixture.

正式 P4 路径要求 multibranch Job 提供 `BRANCH_NAME=master` 且无 `CHANGE_ID`。该要求只限制此构建脚本的发布路径；事件入队、ACR 写入和部署仍分别需要授权。P1/P4 试点保留本地校验标签。P2 正式工作台和依赖须单独装配，P3 预览仍然默认关闭并经 Core 授权。 / Only the master branch job may run the P4 publication path. P1/P4 pilot validation exits before registry publication. Confirm effective job triggers, both registries and downstream consumers before authorizing a build. Four-domain delivery and synthetic integration images remain separate.
