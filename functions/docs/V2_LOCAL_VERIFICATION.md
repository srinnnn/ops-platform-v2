# Functions 本地验证与离线构建 / Local Functions verification and offline builds

当前 [本机核对程序](../scripts/check-local.py)分别运行 P1 公共服务、P4 本机协调、P2 独立工作台与 P3 只读预览测试。公共版本不加载旧报表、专属预览或复查工具。受控组合验证和实际业务验收另行记录。

The [local runner](../scripts/check-local.py) checks shared P1 services, the local P4 coordinator, the independent P2 workbench and read-only P3 preview. Prior project handlers are outside the public build. Record integration and live acceptance separately.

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

`p1-p4` 先核对当前公共服务，再从[固定历史提交](https://github.com/srinnnn/ops-platform-v2/tree/7cb5276b7ccb335e95204a676e12ec134943dd4c/functions)恢复原始组合与测试清单。需在本机备有对应 Git 原件和依赖，缺失时不能通过。历史回放与本轮结果分别留证。旧版测试数字见[原核验范围](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/V2_LOCAL_VERIFICATION.md#L33-L35)。

The combined suite requires the pinned historical Git objects and dependencies. Record current checks and historical replay separately. The historical counts do not establish current coverage.

## P4 本机镜像的固定离线输入 / Pinned offline inputs for the local P4 image

Linux/amd64 构建使用已批准的 Alpine 3.22 企业底座，通过 `FUNCTIONS_BASE_IMAGE` 传入镜像引用。验证用底座摘要为 `sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73`。凭据和实际镜像仓地址由批准的环境提供。

Supply the approved Alpine 3.22 base image through `FUNCTIONS_BASE_IMAGE`. The observed base digest is recorded above. Keep build packages in an approved artifact store.

- `p4_runtime` 提供原 29 个离线 APK/wheel，清单见 [P4 SHA256SUMS](../delivery/p4/runtime/SHA256SUMS)。 / Supplies the original 29 P4 packages and wheels.
- 构建使用固定 Node 镜像和已批准的底座。离线前核实两份镜像与依赖已备齐。 / Verify both pinned images and dependencies are available locally before the offline build.

```sh
docker build --pull=false --network=none --target p4-only \
  --build-arg "BASE_IMAGE=$FUNCTIONS_BASE_IMAGE" \
  --build-arg "SOURCE_REVISION=$(git rev-parse HEAD)" \
  --build-context "p4_runtime=$P4_RUNTIME_DIR" \
  -t ops-platform-v2-functions:local functions
```

仅生成本机镜像。[启动入口](../delivery/p4/container-entrypoint.sh)要求 `--config` 指向只读挂载的合成本机配置，不能传入业务环境配置。进程以非特权用户运行 `p4.cli`，容器端口为 8080。容器的 `GET /api/health` 仅供探针，其他请求限本机。镜像不打包项目工具、日报进程或 P3 计算。

This local image runs the unprivileged P4 coordinator on port 8080 with an explicit, read-only mounted synthetic configuration. Health is a probe only. Other requests require a local peer. The image contains no project tools, reporting workers or P3 handlers.

## 同版验收与历史回放 / Current acceptance and historical replay

按[中台治理](../../docs/CORE-GOVERNANCE.md)核实候选提交、依赖、实际制品及同版回执。此前三容器的装配入口、合成身份和证书要求见[原组合验证](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/V2_LOCAL_VERIFICATION.md#L67-L92)。旧组合仅按原版本核对，不能把本机镜像的健康状态当成真实业务通过。

Use the platform acceptance criteria for the exact candidate and artifacts. The old three-container setup belongs to its own revision. A successful health probe provides no business verdict.

[本机联调程序](../delivery/integration/run.py)只接受固定的回环地址、合成范围和验收证书，拒绝旧试点配置。它分别启动 P2 工作台和 P4/P3 组合入口。就绪检查核对 P2 健康、P3 授权配置和 P4 的三条任务路径，不创建任务。当前缺少旧组合镜像定义，[整站脚本](../../tests/system/README.md)拒绝运行。P1 公共服务、项目功能和真实店铺仍须各自验收。

The local fixture starts P2 and a shared P4/P3 listener using fixed loopback settings, synthetic scopes and a test certificate. Readiness checks P2 health, P3 authorization configuration and the exact P4 task paths. The full system script rejects a missing integration image definition. Verify P1 and project functionality independently.

## P3 共用入口 / Shared P3 listener

装好上文的 P1/P4 依赖后，在 `functions` 目录运行 `python -m functions_listener --config <synthetic-profile>`。本机进程默认监听回环地址。配置只含 `mode`、`core_url`、`root`、`identities`。模式固定为 `local_synthetic`，Core 使用回环 HTTP 地址和合成身份。该源码入口与上方 P4 单域镜像分别验证。共用入口默认对 `/api/p3/v1` 和子路径返回 404，即使已设置 Origin。获准环境须同时设定 `OPS_FUNCTIONS_P3_PREVIEW=1`、固定的 `OPS_P3_CORE_ORIGIN` 和同源的 `OPS_P3_PUBLIC_ORIGIN`。显式启用时缺少许可配置会导致启动失败。独立 WSGI 验证仍可在标准库运行。

After installing the P1/P4 dependencies above, run `python -m functions_listener --config <synthetic-profile>` from `functions`. The local process binds loopback by default. Use a local synthetic profile with mode, loopback Core URL, temporary root and test identities. Check the source listener separately from the P4-only image. The shared listener returns 404 for `/api/p3/v1` and its subpaths by default, including with the origins present. An approved environment must explicitly set `OPS_FUNCTIONS_P3_PREVIEW=1` and provide the fixed `OPS_P3_CORE_ORIGIN` and same-origin `OPS_P3_PUBLIC_ORIGIN`. Explicit enablement requires valid authorization configuration at startup. The standalone WSGI tests use the standard library.

[共享入口测试](../tests/test_shared_p3_preview.py)覆盖默认关闭、授权配置不完整、明确启用时仍拒绝未登记的预览，以及合成路由的权限与请求正文校验。JSON 必须声明长度，上限为 2 MiB。真实业务、Portal 路由与实际镜像须另验。

The shared listener tests exercise disabled routes, incomplete configuration, rejection of unregistered projects and synthetic authorization and body checks. JSON requires a declared length of at most 2 MiB. Verify the actual image, Portal routing and live workflows separately.

## 四域组合的前置条件 / Four-domain composition prerequisites

P2 的完整候选要求 Python 3.13 Debian 及 CPU Torch、模型和同源静态装配，现有 P1/P4 依赖使用 Alpine Python 3.12。P2 Core 模式还要求 Portal 同源工作台路由、注册的品牌/应用/动作，以及成员 POST 的 Core CSRF 传递。现有 P2 HTTP 测试覆盖合成登录、原装配并单测 Core 权限适配，对应真实联合入口仍待验证。

P2 requires a verified common runtime and same-origin integration with Core permissions and CSRF. The upstream test suite covers synthetic HTTP login, native asset assembly, and Core authorization adapter behavior. The shared deployment path remains pending.

## 历史公司构建适配 / Historical corporate builder

[之前的样例、冒烟程序和构建补丁](https://github.com/srinnnn/ops-platform-v2/tree/c12357f26c3d43b2e4ee5d71b54137bbc8dff650/functions/delivery/p4)及[原适配说明](https://github.com/srinnnn/ops-platform-v2/blob/1675bc5c2379bda4606941863f1b46562d7fa1b1/functions/docs/V2_LOCAL_VERIFICATION.md#L110-L116)只供核查历史，不再用于当前候选验收。公司构建、事件触发、制品推送和部署各自核实授权与回执。

The linked historical scripts, sample profiles and build patch are outside current acceptance. Confirm corporate build, trigger, artifact publication and deployment authority and receipts separately.
