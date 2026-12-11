# P4 镜像构建 / P4 image build

V2 构建入口、受控离线包及测试路径见 [V2 本地验证与离线构建](../../docs/V2_LOCAL_VERIFICATION.md)。旧发布入口及访问资料按原仓历史保存。

See the V2 verification guide for build inputs and local commands. The source repository retains historical release procedures.

运行环境位于 `/opt/p4-python`，由系统 Python 创建。PyPI wheel 按发布文件的 SHA-256 校验，pydantic-core 使用与 Alpine 的 musl 匹配的 cp312 构件。BAPE v1 的文件表单解析使用 P4 清单里的 `python-multipart==0.0.32`。构建离线安装 wheel 后执行 `pip check`，导入 pydantic-core 和 python-multipart，对应构建的冒烟检查需在实际运行环境另行记录。

系统信任库随签名的 Alpine ca-certificates 和 ca-certificates-bundle 20261020-r0 更新，覆盖使用系统 TLS 默认设置的调用。复核镜像组件时记录最终镜像中的 Python 与 APK 软件包，以及同一构建的镜像摘要。

容器需要显式挂载配置或选择 SIT profile。可通过 Bee 探测健康检查。正式 SIT 运行需要已接入的员工和 Agent 身份、交接入口、Bee 工作负载凭据，以及 Core 可信任务绑定、工作区及文件服务。构建镜像的过程不执行 SIT 发布。

## 网页复查候选配置

上海 Bee SIT 的发布变量 `OPS_P4_CONTAINER_PROFILE=biore-web-shanghai-sit` 选择通过挂载提供的上海配置。镜像期望只读文件路径 /etc/ops-p4/biore-web-shanghai-sit.json。入口校验 Bee 注入的 `ENV_ORIGIN=sit`。显式传入 `--config` 仍可用于已有挂载配置的环境。缺少配置时入口退出。

启用 ANF/HCO 和 BAPE 时，发布变量使用 `OPS_P4_CONTAINER_PROFILE=first-pilots-shanghai-sit`，`OPS_FIRST_PILOTS_CONFIG_JSON` 填正式登记的 `review_pilots`。使用 `p4-only` 时先只配置 P4 范围，`daily_report` 随组合镜像另行开启。各品牌的工作区密钥由 Bee 单独注入。仓库的 `first-pilots-ci.json` 只供无网络的合成检查。

同一现有服务仅运行已登记的 AF、HCO、BAPE、Rapido、Columbia 时，显式选择 `OPS_P4_CONTAINER_PROFILE=enrolled-p4-reviews-shanghai-sit`。入口只在 `ENV_ORIGIN=sit` 接受，沿 `OPS_AF_HCO_REVIEW_CONFIG_JSON` 的原 AF/HCO 两条配置，并只消费 `OPS_FIRST_PILOTS_CONFIG_JSON.review_pilots` 中固定三品牌的三条配置；该组合不启动碧柔、日报或其他历史业务。原默认入口、AF/HCO 专用模式和原 first-pilots 模式不变，AF/HCO 仍使用原严格合同和旧任务过滤。

该组合要求五个范围的独立工作区凭据及精确停止信任全部齐备。`OPS_P4_STOP_PROOF_TRUST_JSON` 五条信任在五范围内统一验证一次，密钥不得相互复用或与工作负载、工作区凭据复用；缺少任何范围则拒绝启动。不得把五条信任交给原 AF/HCO-only 模式。配置只保存引用，密钥由受控渠道分别注入；健康检查仅返回实际五个范围的停止证明就绪状态，不表示真实店铺已验收。

P4 服务以 `python -m p4.cli --container --port 8080 --config <挂载配置的路径>` 启动。按 [网页配置示例](biore-web.example.json) 设置 `mode=biore_web`、`public_origin` 员工访问 Portal 的 HTTPS 源地址、`biore_archive_core_origin` 受信 Core HTTPS 源地址。受控运行环境分别注入 `OPS_BUSINESS_CORE_WORKLOAD_SECRET` 用于归档和 `OPS_P4_BIORE_WORKSPACE_SECRET` 用于工作区。两个凭据各自使用独立 32 字节值的规范无填充 base64url 表示。网页运行只挂载配置文件，工作区由 Core 提供。同源入口将 `/api/p4/v2/*` 转发到 P4 并保留会话和 CSRF，`/api/core/v1/*` 继续转发到 Core。本地检查可只读挂载 `ci.json` 并显式传入 `--config`。

The image requires an explicit mounted configuration or a supported SIT profile. For isolated smoke tests, mount the synthetic CI configuration read-only and pass its path with `--config`.

在干净的 Windows onedir 发布目录和 Chrome 扩展 dist 构建完成后执行 `python delivery/p4/package-toolkit.py --native <含BioreReview.exe的目录> --extension <dist目录> --output <独立品牌目录>`。Windows 包包含 Enable-BioreAssistant.ps1。员工首次解压到固定目录后运行它，即可注册本用户的登录启动项并启动助手。脚本打包两个不可变 ZIP，以 SHA-256 命名，并原子替换 catalog.json。发布者将目录内容发布到 Core 挂载的 NAS 工具目录，Portal 使用 Core 的品牌工具接口。空目录仍展示两个必需组件的待发布状态。真实员工凭据、浏览器配置及工作数据应存放在构建目录外。
