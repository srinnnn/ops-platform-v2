# P4 本地 Core 适配工作区

[RAPIDO 中台候选](../docs/API_CONTRACT.md#rapido-platform)从原工作台查看本人确认过的标准及每场最近 10 份报告。已撤下或与旧标准身份冲突的场次仅供追溯。插件只读采集，不修改商家参数。

插件优惠券任务在 P4 内压缩采集详情和人工复核记录，归档原文与 Core 状态保持不变。新版可读旧任务。部署前须核实所有接单服务均能读新格式，回退时应保留可读该格式的服务处理已有任务，避免新旧实例混用。

2026-12-22 RAPIDO [多场只读复查](../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)由 [`startLiveWorkbench`](tools/rapido/promotion/review.mjs) 按启动方指定的授权列表启动。每次复查重新核对分页列表、活动详情和必要的商品信息，对照本人的同场确认版本。仅有品牌筛选汇总或样本时，逐件品牌仍待核对。商家排除清单未独立核实时不判整场通过。仅本机候选，未上线。

2026-12-21 RAPIDO [单场快照比对](../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#standard-workbench)由 [`startStandardWorkbench`](tools/rapido/promotion/review.mjs) 在获准的 Ego 列表页启动，仅覆盖登记的 RAPIDO 与 BEANPOLE 共用活动。快照通过私有管道传入，商家商品明细不落盘。打开原复查入口时，[本机服务](../rapido_file_review.py)读取 [P3 当前确认版本](../p3/docs/API_CONTRACT.md#rapido-standard)，[逐项比对](rapido_selection.py)档期、阶梯、开关和商品范围。指定货号按集合双向核对，另列标准排除但已选的货号。无定稿时不反填标准，结束后关闭不能推断档期内状态，排除项未单独核验前整场待核对。无商家写入或平台审批。

2026-12-21 RAPIDO 常规促销的[独立只读报告](../../docs/RAPIDO_PROMOTION_REVIEW_PLAN.md#observation)仅覆盖登记的双品牌共用活动。由 [`reviewPromotion`](tools/rapido/promotion/review.mjs) 在已登录的 Ego 商家页面内取数，[本机复查](rapido_readonly.py)核对详细设置和已选商品。该模式只展示固定汇总和 SOP 对照，不读取文件确认版本，整场待核对。未接入正式任务、员工机插件或商家写入。

AF 和 HCO 活动复查的本地候选支持仅含 Brand、商品编号的原表，默认核对当前品牌全部商品。选填的生效时间用于比对指定促销的起止时间。商品价格不在复查范围。浏览器插件任务保留同一编号对应的不同促销时段。

AF/HCO 复查原件按原始字节归档。仅在这两个品牌的授权范围内，20 MiB 以内的工作簿若因外链和透视记录缓存超过展开限制，临时读取副本可跳过至多 64 MiB 的这两类缓存，实际解析仍限 128 MiB、2,000 个条目。读取公式缓存值，不更新外链。

2026-11-19 五套工具的本机文件归档复用 Core `8f1a9cd` 的文件适配器。配置和补传见下文。

2026-11-17 最新整改：哥伦比亚、Rituals 增加跨浏览器重启的待协调记录；Rituals 在本机核验前检查绑定、Core 状态及标准摘要；三套插件 P4 RPC 无响应时超时拒绝。P4 整组 127 项、最后改动定向 6 项、Rituals 85 项及构建通过；哥伦比亚/Rituals 真实插件与本机组件六个隔离合成场景同轮通过。完整启动竞争、物理停止与正式身份仍未关闭。见 [本次整改与责任](validation/P4_SIDE_FIXES_20261117.md)；下文旧日期按历史范围理解。

RAPIDO 重启恢复整改：持久保存待协调记录，无参数页面拒绝独立降级；仅 Native Host 重新确认 Core 完成才解除对应记录。真实扩展重启及实际调价失租回传已做隔离合成验证；本地计算仍可能继续，平台结果拒收。见 [范围与限制](validation/RAPIDO_RESTART_20261116.md)。

2026-11-16 后续：三套扩展首次结果接收前增加 Core 状态读回；RAPIDO 调价、哥伦比亚及 Rituals 在各自已接入路径增加执行前检查。ANF/碧柔观察到失租后停止 P4 轮询，无法据此证明工具已停止。详细范围、待 Core 确认事项与工具侧缺口见 [启动与运行中失租复核](validation/LEASE_EXECUTION_REVIEW_20261116.md)。

2026-11-16 后续整改：扩展入口使用进程内 `SimpleQueue` 进行短时交接，交接与失败登记排序；已入队的 URL 仍可能在失租后被消费。Rituals 在同一浏览器会话及标签页保留任务绑定，采集前重新核对上下文。浏览器重启导致标签页和 URL 信息均变化、存储写入失败后后台重启等情况仍可能无法识别旧绑定，不能视为启动 fencing。详细限制与验证见 [外部交接和标签绑定](validation/EXTERNAL_HANDOFF_BINDING_20261116.md)。

本地 Python 调用方注意：扩展任务的 `LocalRuntime.run_once` 使用 `launch_mailbox=queue.SimpleQueue()`；旧的 `on_launch` 回调已移除，消费者必须在独立线程取消息且在执行前再次校验。此变更不涉及公开 HTTP 契约。

2026-11-16 本地启动保护更新：本机 HTTP 的创建任务请求与失败登记在同一把锁下确定先后；锁只包围创建请求，不覆盖标准读取和结果轮询。创建请求超时配置不是整个调用的绝对期限；交接期间失败登记要等交接结束。绑定 Core 的扩展在获取本地 context 时重新读取执行/租约并复核本地状态，缺少 Core 连接配置则拒绝交出 context。Native Host 的合成配置需包含 `core_url`，可选 `service_identity`。Rituals 已识别绑定的页面在采集前额外取 context；没有已知绑定的独立工作流程仍按原样运行。

**完整启动安全仍未解决。** 实际打开/采集发生在 URL 交接之后，跨会话或绑定记录丢失时不一定能辨认平台任务。状态回读只是某一时点的观察，不能证明随后租约持续有效。启动后停止、清理、远端副作用 fencing、真实设备身份与每套工具入口覆盖均需单独确认和验证。直接使用 Agent 且未提供带启动保护客户端的消费者不受 runtime 保护。旧记录见 [历史验证](validation/START_RENEWAL_WINDOW_20261116.md)。

启动租约整改：两条执行路径发送 RUNNING 后，由合成 P4 服务身份读回执行，核对执行/任务/来源、RUNNING、租约 ID 和未过期时间，确认后才调用本机工具或返回扩展启动入口；确认失败保持 UNKNOWN。该检查属于隔离本地适配，不能证明真实身份、分布式取消或物理停止已验收。

PR #6整改：完成事件回执之后，由单独P4服务身份读回Core执行状态、任务/来源和结果引用，匹配后才写COMPLETED。迟到回执、读回失败或错绑均保留UNKNOWN和本机证据，需协调后处理。runtime配置支持service_identity（当前默认合成service）；Agent直接调用者需提供completion_client。详见[整改记录](validation/PR6_FIX_20261113.md)。11月11日v1及11月13日v2 Draft包为历史版本，不包含此修复；以当前PR源码为准。

2026-11-13复核及收尾：默认Core验证基线更新为 `e465139fe06d7ded6a645701f33bcd39446072e9`，最新P4联调56项通过；原11月11日交付仍绑定旧基线。详见 [本次复核](validation/CORE_20261113.md) 和 [收尾记录](validation/CLOSEOUT_20261113.md)。新增操作回执的开启模式有单独测试，不把默认关闭模式通过当成全模式通过。本次交付新增v2 Draft，保留旧Draft包。

当前五套工具为 ANF/HCO、碧柔、RAPIDO、Rituals、哥伦比亚，全部归 P4。安踏 POP 已按用户要求移出本轮。此分支托管于 ops-p1-data，不改变业务模块归属。

当前是 LOCAL_SYNTHETIC_ONLY 开发成果：本机 P4 任务 API、Core HTTP 客户端、Agent 领取/续租、结果绑定/落盘与完成确认、可回读重放的摘要审计，以及固定 Core 测试夹具。ANF/碧柔接原 HTTP API；三套扩展在原保存流程绑定平台任务和实际标准。七项合成契约及五套代表性合成闭环已经通过，可进入本轮功能分支和本地审阅附件交付；不表示公司环境或生产验收。

实测范围：RAPIDO原调价页、哥伦比亚原两文件模板完成浏览器操作闭环；Rituals原面板恢复合成标准，使用真实扩展后台和原本机核验引擎处理合成双渠道输入；ANF/碧柔由实际loopback HTTP服务执行，原页面可回看合成结果/审计批次。Core完成状态与摘要审计分别确认。Windows --parent-window兼容、哥伦比亚初始化丢失任务query的问题已修复。Rituals采集输入是合成注入，ANF浏览器采集器为合成适配器，碧柔覆盖计算模块；不称为真实后台采集或所有功能验收。

## 运行与验证

要求 Windows x64、Python 3.12、Node、Go 1.27.3。原工具依赖及锁文件保留在 tools 下。新 P4 代码从仓库根目录执行，避免把 p4/platform.py 当作顶层 platform 模块。

`python -m p4.cli --config <本机合成配置.json>` 启动 loopback P4 API。配置包含 mode=local_synthetic、core_url、root（专属本机数据目录）和 identities（测试访问凭证到 Core 合成身份的映射）。真实身份合同未接入时，生产模式拒绝启动。

`python p4/integration/run_validation.py --core <Core仓库> --go <go.exe> --originals <原P4目录> --deps <已有隔离依赖目录>` 在临时副本构建固定 Core 测试夹具并运行 P4 测试。原 Core 仓库不写入、不推送；不再依赖安踏字节码。`--deps` 只加载已有依赖，不安装或升级。当前机器为 `p4/work/deps`。

哥伦比亚第三方运行库与python_bundle.zip不入Git源码历史：执行 `python p4/integration/restore_runtime_assets.py --originals <原P4目录>` 从原交付恢复并按 runtime-assets.json 核对7份文件；同版资产亦随本轮Draft审阅附件提供。不要使用latest替换。RAPIDO/哥伦比亚日志组件各由 native/build.py 重建，Rituals已恢复原 native_host_entry.py 构建入口。依赖/运行库、源码和本机业务数据分开保存。

## 文件与职责

- platform.py：P4 自有 SQLite 任务、当前 Core 授权检查、幂等与任务/执行映射。
- agent.py：本机执行与结果校验；Core 确认执行完成前不把平台任务标记完成。
- runtime.py：`python -m p4.runtime --config <本机配置>` 单次领取任务；默认15秒续租；输出扩展启动URL供在获准浏览器打开，不自动搬迁登录态。资源身份仍为合成身份。配置含 mode、root、core_url、resource_id、resource_identity 和 tools；HTTP工具配置 url/local_standard_id/request，扩展配置 launch_url。
- native_host.py / extension-bridge.js：另设 com.ops.p4.agent 通道。现有品牌本机组件仍负责原证据落盘。原扩展保存流程已有接线和标准校验，11月11日已完成上述限定浏览器装载/通信验证；11月13日重跑API/Node/native联调，未重跑浏览器界面，完整业务场景仍待验收。
- audit.py：Core确认执行结果之后只上传固定摘要；落盘保留同一事件用于超时回读重放。审计失败不重跑业务，任务保留 audit_pending，须单独用 publish_result 补交。
- integration/core-harness：只注入合成身份、SQLite、数仓和受控测试证据，不用于生产；控制接口仅测试 loopback，需随机 fixture token。
- tools：五套业务源码快照。source-manifest.json 记录原始文件摘要；RAPIDO和哥伦比亚新增日志组件 C# 源码及 build.py，均已重新编译并验证落盘。第三方运行库和实际业务素材索引不进入 Git。

## 接口

POST /api/p4/v1/tasks：创建任务，输入 tool、brand_id、shop_id、application_id、operation、standard_sha256。身份来自 X-P4-Identity 的测试配置映射，不接受 body 自报员工。Idempotency-Key 防止重复创建。

GET /api/p4/v1/tasks/{id}：检查当前员工、品牌/P4/应用/操作授权后回读。

POST /api/p4/v1/tasks/{id}/dispatch：P4 服务以 ops-p4-review 来源向 Core 提交冻结 Envelope，使用独立 task_id 与 Core execution_id。提交结果未知时进入 UNKNOWN，需协调后处理。

任务状态：PREPARED → DISPATCHING → QUEUED → RUNNING → RESULT_SAVED → COMPLETED；失败、中断或证据不完整进入 UNKNOWN。复查结论另存 PASS/FAIL/UNKNOWN，执行完成不等于复查通过。

### 五套工具本机文件归档

在 `tools.<tool>` 下设置 `file_archive_identity` 启用，默认关闭。该 Core 合成身份须对应任务所属员工，并具有相应品牌和应用的 `file.upload`、`file.metadata.read`、`file.download` 权限。隔离 Core 同时打开 `operation_receipts` 和 `operation_receipt_uploads`。

| 工具 | 配置和归档内容 |
| --- | --- |
| 碧柔 `biore` | 使用现有本机 HTTP 配置、冻结清单 ID 和本机 UI 令牌。归档清单里的原始文件和当次审计 ZIP。 |
| ANF/HCO `anf` | 本机服务设置 `ANF_P4_ARCHIVE_TOKEN`，P4 的 `headers.Authorization` 使用相同的 Bearer 令牌。`archive_scope` 指定 `brand`（ANF 或 HCO）、`brand_id`、`shop_id`、`application_id`，与任务和原请求一致。归档原工作簿、复核结果、活动和商品页证据。 |
| 哥伦比亚 `columbia` | 归档与六种复核流程匹配的原表、后台导出、商品大表和当次网页采集，以及本机完整结果与复核日志。 |
| RAPIDO `rapido` | 调价复核归档价格表、后台表及实际提供的时间表。上架后导出复核归档后台表、用于本次绑定的调价清单及实际使用的上架清单、分销、跟随表。两条流程都保存当次完整结果和日志。 |
| Rituals `rituals` | 归档本次标准引用的原 PDF、确认标准和所选页、两渠道快照、运行结果 JSON 和复核 CSV。既有 PDF 若没有保存历史文件名，显示摘要命名。 |

三个扩展的 `tools.<tool>.archive_root` 与 P4 Native Host 配置里的 `archive_roots.<tool>` 使用同一绝对目录。哥伦比亚和 RAPIDO 指向原日志组件的 `日志` 目录。Rituals 指向原本机组件的 `RitualsPriceAudit` 数据目录。现有 `origins`、Core 地址、任务库和测试身份按两侧原配置填写。

任务接口的 `file_archive` 分别显示 `inputs`、`output`、对应的本机引用和每个文件的角色、文件名、操作 ID、文件 ID、大小及 SHA-256。两部分全部经过 Core 授权下载并确认 `OBJECT_VERIFIED` 后，总体状态才是 `VERIFIED`。业务结论和 Core 执行状态各自按既有规则判断。归档限额为单文件 10 MiB、每阶段累计 50 MiB。

用 `python -m p4.runtime --config <本机配置> --retry-file-archive <任务ID>` 恢复原操作。已暂存文件按原操作 ID、幂等键和原字节继续。若结果仍未知，保留 `PENDING`。明确的 `FILE_OPERATION_NOT_APPLIED` 需单独协调。未完成本机暂存时，要保留原工具落盘目录或服务。补传入口独立于业务领取和运行。

固定 Core 版本、测试命令及逐工具范围见 [本地归档验证](validation/FILE_ARCHIVE_20261119.md)。正式 NAS、公司员工身份、跨设备与生产暂存保护待公司环境验收。

### 碧柔网页任务运行配置

`biore_web` 通过 Core 工作区 API 保存任务、冻结输入、进度、报告及文件回执。部署使用 [网页配置示例](../delivery/p4/biore-web.example.json)，以受控环境变量分别注入工作区与文件归档凭据。运行此模式只需挂载非秘密配置文件。Core 提供 NAS 上的原表、结果包和工具集。独立员工机继续使用原采集及结果暂存路径。

`local_synthetic` 及隔离测试保留本地 SQLite 和既有接口。切换已有 SIT 任务前，按开发说明盘点存量并导入可迁移的非敏感工作区状态，再更换运行配置。

### 碧柔服务归档本地联调

本地可将 `CoreServiceFileTransport` 注入 P4 协调器和 `LocalRuntime` 的 `biore_file_service`。传输使用调用方提供的工作负载凭据回调，向 Core 取得任务短期凭据，再按稳定操作 ID 上传或查回执。P4 对照台账核对任务范围、文件角色、名称、大小和 SHA-256。两类文件的已提交回执均匹配时，服务端归档标为 `VERIFIED`。员工下载及字节核验使用 Core 现有员工授权入口。

使用 `python -m pytest -q p4/tests/test_core_service_files.py p4/tests/test_biore_file_archive.py` 运行定向测试。实际 HTTP 隔离联调使用 [Core PR #62 的固定提交](https://github.com/srinnnn/ops-core/pull/62/commits/7b7a3794c4666ab1532ad35a63767fa3f77b1f49)、合成身份和本地目录。真实工作负载身份、碧柔应用权限、正式容器启动接线与公司 NAS 待上海 SIT 验收。

2026-11-23 使用隔离 Core 夹具运行 `python -m pytest -q p4/tests`，169 项通过。联调依据见 原仓《碧柔 P4 上海 SIT 联调登记 V0.3》。

### 碧柔员工端文件交接

隔离环境在 P4 协调器配置中设置 `enable_biore_handoff: true`。员工端运行配置在 `tools.biore.archive_handoff` 中指定协调器的回环 HTTP `url`，例如 `http://127.0.0.1:19140`，以及协调器 `identities` 中对应任务员工的 `identity`。原工具继续使用现有本地 URL 和冻结计划。

复查完成后，员工端提交该次 P4 专用证据 ZIP。P4 核对员工、执行 ID、已保存结果、冻结计划和 ZIP 及原表摘要。P4 从 ZIP 保留原表的原始字节和完整结果包，在同一事务登记两类文件。已收妥的文件显示待归档，同一 ZIP 重发保留原操作 ID。收到 P4 的暂存确认后，员工端释放额外暂存字节。回执丢失时，用员工端配置运行既有 `--retry-file-archive <任务ID>` 重发原包。

隔离 P4 协调器的启动配置同时设置 `enable_biore_handoff: true` 和 `biore_archive_core_origin`，例如隔离 Core 的回环地址。启动进程从 BEE 保密配置对应的环境变量 `OPS_BUSINESS_CORE_WORKLOAD_SECRET` 读取凭据，格式为 32 字节的无填充 Base64URL。源地址配置使用 HTTPS，`local_synthetic` 允许回环 HTTP 测试。缺少有效凭据时，该配置会在启动时被拒绝。

后端随暂存一起登记碧柔归档任务。一个后台 worker 在启动后扫描台账，在超时、限流和 5xx 后以 5 秒起步，最多间隔 5 分钟继续。补传先查回执，再按原操作 ID 只补未确认文件。权限拒绝、冲突和数据错误保留待处理，经核对后用 `python -m p4.cli --config <服务端配置> --resume-biore-archive <任务ID>` 恢复后台处理。进程重启需保留配置中的 `root` 数据卷。旧版已暂存的任务可以重发原交接包补登记，沿用已保存的操作 ID。正式容器的 BEE 注入、Core 任务绑定和远程员工交接还需在 SIT 接线和验收。

定向回归入口为 `python -m pytest -q p4/tests/test_biore_file_archive.py -k employee_handoff`。覆盖员工和执行归属、损坏或无效包、响应丢失、原包重发、篡改后冲突及服务端继续归档。

本地 P4 全组回归 170 项通过。最终将暂存直传补传限定为碧柔后，碧柔与 ANF/HCO 定向回归 19 项通过。另通过回环端口启动协调器 CLI 并读回交接路由。

B2、公司 UAC、NAS、真实数仓和商家账号未验收。

## ANF/HCO 与 BAPE 的 Core 工作区

共享容器的正式试点为每个品牌及应用配置独立 Core 工作区凭据。任务、进度、结果和待归档文件摘要通过工作区 API 保存。P4 临时持有上传字节，Core 文件服务保存正式文件和回执。P4 实例重新启动后，按原操作 ID 查回执。未产生回执且服务端没有文件字节时，原上传方可按同一任务重发相同文件。

盘点旧库时先停止写入，从一致性副本取得 SHA-256，再运行 `python -m p4.pilot_legacy <tasks.sqlite> --sha256 <摘要>`。只读盘点不读取归档 BLOB。维护函数 `p4.pilot_legacy.restore_task` 在已登记范围内接收原任务 ID、所有者、幂等键、历史修订及文件操作 ID，先核对已有 Core 回执，再创建工作区。同一输入可重复检查，状态有差异时暂停。Core 新修订从 1 开始，源修订单独保留。历史仅在 SQLite 中的待传字节须用原文件继续提交。

## 当前交付门槛

本地公共能力与代表性闭环通过，不代表Portal或公司环境已经可用。本轮交付为P4-core-integration-v1功能分支及仅供本地合成复审的Draft附件；真实UAC、服务/设备身份、NAS、数仓、商家后台采集仍待各自验收。Core不上传，main不合并，不发布正式版本。完整结果以validation/STATUS.md及固定提交证据为准。

用户已明确批准本任务跳过缺失的 software-delivery-control 1.6.3 技能包门禁；此为任务级例外，不修改总规则。

### AF/HCO 浏览器复查交接（上海 SIT 候选）

原派发和定时接口接受显示名称与通知偏好组成的 browser_setup。复查服务在冻结原件上绑定设置摘要，Core 在原交易中保存名称、可选通知和原执行号，保留定时本人提前提醒。设置不传给采集端。只有当前操作者能回读且仍有效的已提交授权可以与本次复查并存，授权回执仍须本人确认。身份、授权、原件、时间或提交结果不确定时不自动补发。

原单回读中的浏览器登记可为 pending、registered、expired。仅在按原任务核对未派发时返回 unsubmitted。失联后先查原单，原执行号或原准备键与既有设置匹配才继续。已过期保留历史，禁止改名、补提醒或重新执行。
