# PR #3 交付证据 / Delivery review evidence

审核对象为 `913271b2e61e473ad2a5b022165a04005a35e446` 的代码及以下三个固定候选。此目录仅供本地审阅。公司仓构建、推送和发布仍待单独授权。 / The reviewed code and candidate commits remain pinned. The evidence update adds no corporate build or release authorization.

| 实际差异 / Delivery patch | TARGET_BASE_SHA | DELIVERY_SHA | 新增 / 修改 / 删除 | 补丁回放 / Replay |
| --- | --- | --- | ---: | --- |
| [Portal](portal-delivery.patch) | `b7280e59ac26254374eb823ec9bbf31544cf3d77` | `6e11b7f8924a155446ae66223cfd4d3b06ab57bc` | 28 / 3 / 0 | 目标树完全相同 / exact tree |
| [Core](core-delivery.patch) | `a8e143dcf3c58693955359bd678b1981e7a57077` | `f073acfbcc7730f81bfefe7616d251cd9144ab5c` | 0 / 3 / 0 | 目标树完全相同 / exact tree |
| [Functions](functions-delivery.patch) | `9506c48e2dbac039004bf4e59f1264b1b16a88e3` | `32ebda0b277c7e8eab72092769f0f18d36bcf27d` | 20 / 10 / 0 | 目标树完全相同 / exact tree |

[校验清单 / Manifest](delivery-manifest.json) 包含候选作者与提交者、时间、原始提交对象内容 SHA256、父提交和树、每个路径的 A/M、两端文件模式、Git blob ID、字节长度及内容 SHA256。新增文件的基线项为 null。[证据文件校验和 / Evidence checksums](SHA256SUMS) 覆盖此目录内除校验表自身之外的所有文件。 / File hashes cover raw Git blob bytes. Patch hashes cover each distributed patch byte-for-byte.

**验证。** 三个本地候选仓分别执行了 `git rev-parse HEAD HEAD^`、`git diff --name-status --no-renames HEAD^ HEAD` 与 `git diff --check HEAD^ HEAD`。Core 和 Functions 的空白检查退出码为 0。Portal 退出码为 2，来自 `collage.js`、`index.html`、`wireframe.js` 的三处来源文件尾空行，三者均与固定 GitHub 源 blob 相同。所有补丁在新的本地临时 Git 索引内从相应父树执行 `git apply --cached --check --binary`、`git apply --cached --binary`，`git write-tree` 均与 DELIVERY_SHA 的树一致。检查使用原提交对象，未重建候选。 / All 64 paths matched the reviewed mapping; no removals or unchanged corporate archives were included. Portal's three source-identical EOF notices are retained in the manifest. Exact replay verifies content, paths and modes together.

**Functions 的一处测试夹具。** 原版单元测试在删除行中使用顺序字节构造的固定样例，原始文本差异会把旧值带入审核包。该路径采用 Git 标准正向 literal 补丁，仅包含候选内容；同时提供可逐行阅读、可扫描的[完整候选测试文件](functions/after/test_p4_stop_proof.py)。其余文件使用正常文本差异。 / One changed test is encoded as a forward-only Git literal so the removed fixture value is excluded. The complete readable replacement and its SHA256 are provided; the package uses the repository's existing secret-scanning rules.

## Functions 公司构建入口 / Corporate build driver

| 文件 / File | Git blob ID | 原始字节的 SHA256 / Content SHA256 |
| --- | --- | --- |
| [基线完整文件 / Original](functions/before/build-bee.sh) | `2312672bca5cffda5e8d380c49e0b4ead4d21391` | `8302d883c882692d26da1e96c35145f4177493932c64b865935ed624cf6a9188` |
| [候选完整文件 / Adapted](functions/after/build-bee.sh) | `d7d280f9a5125b27d0ec7e37e82d9599895478a4` | `92d2ca30a31a8897d69f600694749426038b6c35de5303146d2ccc7adcb0b195` |
| [单文件差异 / Script-only patch](functions/build-bee.patch) | 对应公司路径 / `delivery/p4/build-bee.sh` | `151381a06a6a0724b18f65d5c73f2598958c03b96a22497d8cf866f6dab7d04e` |

两份脚本直接由指定提交的 Git blob 导出。单文件补丁在本地临时工作区以 `core.autocrlf=false` 回放后逐字节匹配候选文件。该步骤未运行构建脚本。命名上下文、Python、BuildKit/Buildx 要求、历史镜像可用性及当前限制见[构建条件与证据](functions/runtime-evidence.md)。 / Both script snapshots are verbatim blobs. Script-only replay yielded the exact after-file without running it. The linked evidence separates historical image resolution from current BEE availability.

## Portal 待完成 / Open Portal work

- **P2 工作台产物缺失。** 本轮只读核对原候选 Windows 构建输出，`frontend/dist` 有 22 个文件，仅一个 HTML 入口 `index.html`，未见 P2 工作台入口和对应独立产物。`modules/p2-image/workbench-path.js` 仅为指定本地 origin 挂载工作台。 / The retained build output contains no assembled P2 workbench. The module's origin check targets the local environment.
- **P2/P3 正式代理缺失。** 公司候选的 `deploy/core-sit.location` 只明确配置 Core、P4 和 P1。`deploy/nginx.conf` 将未配置的 API 返回 503；普通前端路由回落到 SPA。P3 Vite 本地代理的回归结果不覆盖正式 Nginx 路由。 / The candidate's company Nginx configuration lacks P2/P3 production routes. These findings apply to the candidate configuration; no live routing change was made.

## 复审门禁 / Review gates

[触发链、发布记录与镜像写入证据](trigger-evidence.md) 分别列出已有记录和缺失配置。P1 Hook、有效 Poll SCM 与事件入队、生产下游订阅、当前镜像仓写入者全集与标签保护均为 UNKNOWN。两个历史 SIT 任务按七位版本匹配；本轮候选没有公司构建、镜像或部署回执。 / Corporate writes remain blocked. This packet is submitted for independent review and preserves the draft state.
