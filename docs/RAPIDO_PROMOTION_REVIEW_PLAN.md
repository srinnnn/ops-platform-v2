# RAPIDO 常规促销配置与复查

本项目已暂缓。下文仅记录原版插件操作，不适用于当前公共插件。

[中台候选](https://github.com/srinnnn/ops-platform-v2/blob/60beb188f4c80c54ec33a9f03acc9ace79bdfd01/.srin/tasks/rapido-platform/REQUIREMENTS.md)沿用原工作台和员工数字工作站插件。满减与满件折共用常规促销入口，按活动编号分别保存本人确认的标准和复查报告。未部署，未新增授权，不修改商家后台。

本机候选支持[多场只读复查](https://github.com/srinnnn/ops-platform-v2/blob/60beb188f4c80c54ec33a9f03acc9ace79bdfd01/.srin/tasks/rapido-multi/REQUIREMENTS.md)。启动方指定已获准的活动，运营在原配置工作台逐场确认标准，在复查工作台按场查看本次实况与差异。保留[单场快照比对](https://github.com/srinnnn/ops-platform-v2/blob/60beb188f4c80c54ec33a9f03acc9ace79bdfd01/.srin/tasks/rapido-standard/REQUIREMENTS.md)、手工预览、本地模拟与[独立只读报告](#observation)。本机确认仅供复查，不代表平台审批。未修改商家配置，未接入正式任务或统计，未上线。

## 运营从哪里开始

### 中台工作台（候选）

1. 在同一 Chrome 浏览器登录员工工作站和商家后台，按[插件说明](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/frontend/anf-extension/README.md)授权 RAPIDO 网站。商家后台只留一个「商城 → 活动管理 → 商品促销管理 → 常规促销活动」列表页。查看已有版本和报告无需重新取数。
2. 打开「配置工作台 → RAPIDO → 常规促销」。首次点击「读取常规促销活动」，已有列表时可点击「更新活动列表」。同名活动按编号区分。按独立定稿填写本场模板或手工填写标准，预览后核实品牌、档期、档位、参加和排除货号，再确认本版。确认中断时先查当前版本和历史版本。
3. 在「复查工作台 → RAPIDO → 常规促销」读取或更新该工作台的活动列表，选中同一编号。先展示已有报告。点击「取数并复查」或「重新取数并复查」后保持两页打开，插件自动领本人的读取任务。换版后按新标准重新取数，旧报告仍按取数时的版本展示。
4. 核对报告中的采集时间、确认版本、差异及待核项。缺少独立标准时只能查看实况。若读取中断，先查历史报告，恢复商家登录和插件连接后再决定是否重新取数。原调价、上架前后和优惠券仍从各自原任务查看。

### 本机标准文件与自动比对

1. **尚未收到定稿时**，只核对本场模板中的活动编号、名称、优惠方式及已登记的品牌。待填项留空，不用实店设置、操作说明中的示例或模拟结果代填。可在「复查工作台 → RAPIDO → 常规促销」按编号选择场次，查看已核实的设置和待核原因。
2. **收到独立定稿后**，在「活动标准」按定稿补齐适用品牌、精确到秒的北京时间、商品范围和排除情况。品牌栏留空时选择 RAPIDO 或 RAPIDO 与 BEANPOLE 共用。排除情况还不清楚时选「未确认」。从第 15 行按门槛递增连续填写 1 至 100 档。满减填门槛和减免金额（元），满件折填件数和折数，不加「折」或百分号。
3. 每场一张「商品清单」，共用活动将两品牌的货号填在同一张表。从第 5 行开始，B 列填参加货号，C 列填排除货号。每列独立连续填写，每格一个文本货号，保留前导零和大小写，两列不得重复。选「全部商品」时 B 列留空，仅选「有排除」时填 C 列。
4. 在「配置工作台 → RAPIDO → 常规促销」按编号选中本场，选择填好的 `.xlsx`。按提示修正对应单元格，核对预览中的品牌、档期、档位、商品范围、数量及固定设置，再点击带有版本号的确认按钮。仅选择文件或手工预览不会保存版本。内容有变动时重新选择文件并确认。确认中断时先核对当前版本，暂勿重复提交。
5. 点击「到复查工作台查看自动比对」，核对场次、标准版本、确认时间和采集时间。多场模式下，进入场次、切换场次或点击「重新取数并复查」都会重新读取该场实况，沿用本人已确认的标准。登录失效或连接中断时先在 Ego 恢复登录和工作台连接，再发起复查。

P4 分别列出设置差异、少选、多选及应排除却已选的货号。商品清单未读全时不据此认定漏选。未命中标准排除货号不能证明商家没有排除商品。商家排除清单未单独核验时，整场仍待核对。活动结束后看到关闭，无法据此判断档期内是否启用。

### 保留的手工预览与独立模式

1. 在原配置工作台选择 RAPIDO，打开常规促销。按本场已确定的活动方案填写配置。参考《RAPIDO常规促销活动配置SOP(1)》中“活动促销配置”的五段说明和五张图，示例里的活动名、日期和优惠数值不带入本场。
2. 选择满减或满件折，逐档填写门槛和优惠，再选全部商品或指定货号。预览时逐项核对生效时间、开关、阶梯和商品范围。出错时回到对应字段或行修正。任何输入变动都使旧预览失效。
3. 本地模拟环境中，确认后读回配置，从结果进入原复查工作台，点击“重新取数并复查”。返回配置工作台选择同一活动、修改并确认下一版。在复查工作台选择旧版，重新核对时可看到当前配置与旧版的差异，原核对记录保留。普通预览环境仍止于草稿。

[独立只读报告](#observation)在原复查入口展示固定汇总和十项常规设置。重新打开仅重读同一份报告，不读取文件确认版本。

**沿用** P3 配置工作台、P4 复查工作台、原品牌权限、执行记录和管理中心。RAPIDO 既有调价与促销时段、上架前、上架后、优惠券四类及历史结果全部保留。调价中的促销时间表仍用于原核价流程。

**合并** 满减和满件折的活动信息、档期、叠加规则、商品范围及预览，只在阶梯处区分金额和件数。每场活动独立形成标准，不能把两类门槛拼进同一组阶梯。

**删除** 本次不删除已有功能或数据。规划中取消为两类优惠各建页面、重复填报和在 P4 再录一份预期值的做法。

## 一场活动的检查规则

- 活动名称必填。起止时间精确到秒，统一按上海时间（UTC+08:00）解释，结束晚于开始。活动启用，适用全会员，每天生效且每天不限时。每日不限时仍受整个活动档期约束。
- 常规组合允许优惠券。积分、现金券、计算商品原价、红包和余额均关闭。允许优惠券只说明活动开关，不能推断某张券一定可用。品牌特例单独核实依据和适用范围，未确认前不得按常规组合判通过。
- 满金额逐阶减固定金额，门槛与减免额以元填写，精确到分，减免不得超过门槛。满件折按正整数件数填写门槛，优惠填折数。比较前核实商家折数与比例的单位。两种阶梯均按门槛严格递增，逐档保存对应优惠，不把示例档数或常见末档设成限制。
- 全部商品和指定货号只能选一种。指定时逐项保留原始货号的前导零和大小写，拒绝空项和重复项。常规促销选择“全部商品”只表示参与范围。商家“全场促销”标签须单独核对，不能因范围相同就改判活动类型。

## 商家只读取数

在 Ego 通过“商城 → 活动管理 → 商品促销管理 → 常规促销活动”核对。双12甄选礼遇已确认由 RAPIDO 和 BEANPOLE 共用，此决定只适用于该场。其他场次的应参加品牌以独立定稿为准。多场模式按商品目录的品牌字段筛查已选商品，核对商品编号与货号。仅有汇总数、抽样或标题时，未逐件核实的品牌仍待核对。选「全部商品」时，已选商品筛查不适用，实际品牌范围仍待核实。

<a id="standard-workbench"></a>
### 启动本机文件比对

1. Windows 本机需有 Node、`py -3` 及该解释器隔离模式可用的 `openpyxl 3.1.5`。在 `frontend/frontend` 按项目约定运行 `pnpm build`，使用同版本的 `frontend/frontend/dist`。准备仓库外已存在、可写且仅供本人使用的标准目录和空闲端口。不要同时设置 `WORKSTATION_RAPIDO_OBSERVATION` 或 `WORKSTATION_RAPIDO_CORE_FIXTURE`。
2. **多场实时复查**使用 [`startLiveWorkbench({page, reader, targets, directory, port})`](../functions/p4/tools/rapido/promotion/review.mjs)。`page` 是工作台页，`reader` 是同一获准 Ego 会话中另开的已登录商家常规促销列表页。`directory` 为上述目录的绝对路径，`port` 为 1024 至 65534 的整数。`targets` 是启动方指定的授权活动数组，优先按字符串 `rule_id` 定位，可附 `name`、`kind` 复核。缺编号时，仅当完整列表中名称和类型精确匹配且唯一，才取回该编号。后续按编号绑定版本。
3. [采集器](../functions/p4/tools/rapido/promotion/readonly.mjs)逐页校验活动编号、页码与总数。缺页、重复、歧义或身份不符时停止匹配。成功后保留连接页和商家列表页。每次复查重新核对列表，只读所选场次详情、必要的商品与品牌信息，再读详情核对前后一致。档期变动与独立标准逐项比对。采集失败、版本变化或迟到的其他场次结果不能替代本次实况。
4. 活动对应的待填模板由启动方使用 [`standard_template(scope, *, sample, coverage)`](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/rapido_file.py) 生成。保留本人原标准目录可续用已确认版本。商家查询在浏览器内同源完成，登录信息留在浏览器，实店商品明细仅在内存处理。禁止预检、导出、填改表单、启停或保存。

刷新或关闭商家列表会断开该页的只读连接。保留原工作台和连接页。连接页显示「复查连接已中断」时，由助手在同一 Ego 任务中用原连接页和原端口调用 `startLiveWorkbench({reader, port})`，打开新的商家列表并复核主体。沿用原登记范围与本机服务，不重传标准、不重复确认。收到重新连接的通知后，等待中的复查页自动重新取数。若连接页也已关闭，则按上述步骤重新启动并复用原标准目录。

### 保留的单场快照模式

1. 沿用上述本机环境，在已授权的 Ego 专用商家列表页调用 [`startStandardWorkbench(page, scope, directory, port)`](../functions/p4/tools/rapido/promotion/review.mjs)。`page` 是该页，`scope` 仅含[本场登记](../functions/p4/tools/rapido/promotion/activities.json)对应的 `rule_id`、`name`、`kind`、`starts_at`、`ends_at`。
2. 采集器核对商家主体及唯一记录，在原页面内同源读详情、按需查已选商品、再次读详情。快照通过启动时的私有管道送入本机进程。页面不能上传或替换快照。重开 P4 仍用当前确认版本核对同一份快照，不会重新请求商家。
3. 启动函数在原页完成一次性授权，返回汇总 `observation`、进程号 `pid` 和端口 `port`。仅在该 Ego 浏览器会话中打开 `http://127.0.0.1:<port>/workspace/workbench-p3` 或 `/workspace/workbench-p4`，选择 RAPIDO。退出登录后原授权失效。

详见 [P3 文件与版本契约](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-standard)和 [P4 比对返回值](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/docs/API_CONTRACT.md#rapido-standard)。文件演练单独使用模拟样例和模拟版本。原[手工预览](https://github.com/srinnnn/ops-platform-v2/blob/60beb188f4c80c54ec33a9f03acc9ace79bdfd01/.srin/tasks/rapido-promo/REQUIREMENTS.md)、[模拟商城](https://github.com/srinnnn/ops-platform-v2/blob/60beb188f4c80c54ec33a9f03acc9ace79bdfd01/.srin/tasks/rapido-interfaces/REQUIREMENTS.md)与下方独立只读报告继续按各自方式运行。

<a id="observation"></a>
### 独立只读报告

1. 由获授权的本机操作人员在 Ego 专用任务页进入指定商家的常规促销活动列表。调用 [`reviewPromotion(p, scope)`](../functions/p4/tools/rapido/promotion/review.mjs)，其中 `p` 为该页，`scope` 为独立核定的活动编号、名称、类型和起止时间（`rule_id`、`name`、`kind`、`starts_at`、`ends_at`）。五项摘要须与[本场登记](../functions/p4/tools/rapido/promotion/activities.json)一致，且当前列表只匹配一条指定记录。
2. [采集器](../functions/p4/tools/rapido/promotion/readonly.mjs)在商家页面内同源读取详情，按原样取得的已选编号查询商品，再读一次详情。只查已选商品，不改变表单，不预检、导出或提交配置。登录信息留在浏览器。请求超出指定范围、详情前后变化或商品证据不完整时停止，不出具报告。
3. 本机 [P4](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/rapido_readonly.py) 核对设置和商品，操作人员仅将返回的汇总、内容摘要和脱敏请求记录用 `fs.writeFile` 的 `flag: 'wx'` 写入仓库外的受控新文件。不得存储原网页、会话或商品明细。核验文件并记录其 SHA-256。
4. 沿用上文的前端构建步骤，在独立终端将 `WORKSTATION_RAPIDO_OBSERVATION` 指向该文件的绝对路径，`WORKSTATION_RAPIDO_OBSERVATION_SHA256` 设为上述小写摘要，`PORTAL_FIXTURE_BASE_PORT=21871`。在仓库根目录运行 `node frontend/tools/workstation-preview/workstation-preview.mjs frontend/frontend/dist`。不设置 `WORKSTATION_RAPIDO_CORE_FIXTURE` 或 `WORKSTATION_RAPIDO_STANDARD_DIR`，不加 `--ensure`。仅本机员工入口可[查看报告](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/docs/API_CONTRACT.md#rapido-observation)，工作台不连接商家。

### 已核实的页面与接口

| 验证位置 | 观察到的请求或页面事实 | 开发时要守住的条件 |
|---|---|---|
| 常规列表及翻页 | `/inno/promotion_rule.php` 初始页是 HTML。翻页向同路径 `?is_ajax=1` 发送 POST，含 `act=query`、起止日期、页码、页大小和起点等。返回的 `content` 是 HTML，另有 `filter`、总页数和错误字段。已走第二页并返回 | 只读获取授权范围内的活动。按详情链接的 `rule_id` 去重，验证分页和总数，不能靠名称匹配或从未取全的列表判漏配 |
| 按货号查询 | POST `?act=search_sku`，参数 `search_txt`。用合成未命中值看到了规则名、启用、匹配编码和数量字段 | 仅作定位。匹配结果无法证明参与范围完整 |
| 同一份 SOP 中的满件折样例 | GET `?act=edit&rule_id=…` 返回配置页。观察到 `condition_type`、启用、时间模式/起止、限时、六项开关及 `user_rank[]`。每档的 `condition_number`、已勾选的 `gift_type` 与 `gift_val` 使用动态下标 | 按档及勾选状态关联，不读取未启用输入框的残值。积分字段名有前导空格。按实际会员选项集合验证，不仅看“全选”框。历史活动当前开关不能倒推原档期 |
| 指定商品 | `is_all_goods` 区分范围。“查看已选”触发 `?act=goods_query`，返回成功。页面脚本声明 POST 参数 `goods_ids`、`keyword`、`show_select=1`。样例超过一万件，原始已选标识集合、读回去重标识、页面计数一致，逐项可读货号 | 标识与货号分别取证。按集合双向核对，计数相同也要找被换掉的货号。对空页、重复、失效货号、同货号多商品或采集中途变化单独报出，禁止静默截断 |

“导出已选”仅核到链接 `act=export_goods` 和 `rule_id`，未下载。已打开两类空白新建表单，未提交。满减多阶、全部商品、品牌特例、排除项及实际订单叠加尚未做实店验证。

### 配置端的只读核查与本地实现

| 项目 | 实见内容 | 仍需验证 |
|---|---|---|
| 活动与阶梯 | 常规活动的空表单以 `rule_id=0`、`rule_type=0` 提交。满减为 `condition_type=1` 和 `gift_type=8`，满件折为 2 和 6。门槛、勾选项、优惠值按档号关联。名称最多 20 个 UTF-16 代码单元 | 实店新建回执、编辑约束和精度 |
| 商品定位 | `act=goods_query` 按 `goods_sn` 用合成货号查询，HTTP 200、错误值 0、页数 0。指定商品用 `goods_ids` 传商品编号映射 | 命中、多匹配、跨页和排除项。每版固定货号与编号，读取有歧义时待核对 |
| 预检 | 表单脚本将 `rule_id`、`start_time`、`end_time`、`avlid_begin_time`、`avlid_end_time`、`goods_ids_str`、`is_all_goods` 发往 `?act=validate_goods_id&is_ajax=1`。保留原拼写 | 未向商家发送预检。冲突、失败和成功响应待验证 |
| 写入与读回 | 表单向 `promotion_rule.php` 提交 URL 编码的 POST，操作为 `act=update`。可按规则编号读取编辑页 | 仅[模拟商城](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/tests/rapido_workbench.py)执行写入。回执结构、活动编号绑定、写后延迟与重试安全性须在获准测试店验证 |

本地通过[配置接口](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-simulation)连接[测试 Core](../backend/internal/core/rapido_promotion_workspace.go)、[表单转换](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/rapido_merchant.py)和[独立比对](https://github.com/srinnnn/ops-platform-v2/blob/e8c03c406fa2876a7372b31d23b0d8633e76ccf5/functions/p4/rapido_promotion.py)。只有同一会话成功预览的内容可确认。读回缺证时不得报成功。P4 读取当前模拟商城数据，核对结果与配置回执分开。停止进程后测试版本与历史失效。

本地复现时，在 backend 下用 `go test -tags=baseplatform -c -o <仓库外测试程序路径> ./internal/core` 编译测试程序。在 frontend/frontend 下按项目约定构建，返回仓库根目录。在当前终端将 `WORKSTATION_RAPIDO_CORE_FIXTURE` 指向该程序绝对路径，设置 `PORTAL_FIXTURE_BASE_PORT=21861`，运行 `node frontend/tools/workstation-preview/workstation-preview.mjs frontend/frontend/dist`。仅使用员工端回环地址与模拟商品（0012、A010、AB123、B009、S00001 至 S12000），不传商家会话。

## 分阶段接入与验收

### 一、本地生成标准草稿

Portal 在 [原工作台](../frontend/frontend/src/workspace/TaskLaunch.tsx)内展示预览，按品牌目录和查看权限控制入口。沿用同源会话、来源校验和防跨站请求校验。服务端在 [P3 预览入口](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/api.py)接入 `POST /api/p3/v1/brands/{brand_id}/rapido-promotion-previews`，通过 [Core 权限查询](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/auth.py)复核 RAPIDO、P3、`p3-rapido-promotion` 和本人 `view`，不要求或授予执行权限。共用服务默认关闭，未启用时明确提示不可预览。

P3 校验全部输入，按统一格式生成标准内容、版本和 `standard_sha256`。摘要用于识别内容，不能充当审批回执。预览不建执行任务、不保存正式版本、不访问商家。输入相同应得到同一摘要，变更任一业务值应更新摘要。切换品牌、撤权或旧请求晚到时不得显示原结果。

用桌面、手机和深浅色偏好走完原入口。分别验证两类多档优惠和两种商品范围。反例覆盖错品牌、缺权限、失效会话、缺防跨站凭据、服务关闭、时间倒置或时区错误、空档、门槛倒序或重复、非法折数、超额减免、空货号、重复和全量混选。拒绝时不得生成可用草稿。回归原 P3 预览和 RAPIDO 四类复查。

### 二、确认并保存不可变版本

[中台 P3](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md#rapido-platform)通过[专用工作区](../backend/docs/API_CONTRACT.md#rapido-platform)绑定员工、品牌、店铺、活动和适用范围。确认时核对当前预览版本和摘要，保存确认人及时间。同版同摘要返回原记录。修改内容须重新预览并确认，旧报告仍指向原版。本机文件模式沿用 SQLite，原模拟商城由测试 Core 临时保存，三者记录独立。

### 三、按已确认标准复查

[本机文件比对](#standard-workbench)自动使用适用的最新确认版。[本地模拟](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/RapidoPromotionReview.tsx)支持按版本核对。[独立只读报告](https://github.com/srinnnn/ops-platform-v2/blob/609c3fa354cc2f7880483d016bc47a812ca0b216/frontend/frontend/src/workspace/RapidoObservation.tsx)将 SOP 常规设置与实读值逐项对照，排除项尚未单独核验。不能用模拟版本或 SOP 示例判断实店漏配、错配。正式接入时须复核本人权限、品牌、店铺、活动身份、批准状态和内容摘要，拒绝草稿、跨店引用、被替换的内容和仅凭同名匹配的活动。固定版本后再独立读取商家实际配置，禁止用实采值反填标准。

[中台 P4](../functions/docs/API_CONTRACT.md#rapido-platform)按本人和场次创建读取任务，固定取数时的最新确认版本。插件在已登录的商家列表页核实主体并只读采集，登录信息保留在浏览器。服务端核对活动编号、名称和类型，按独立标准重算差异。取数期间确认了新版时拒收过期结果。促销读取无需登记设备。优惠券立即任务仍需指定本人设备、逐单授权和人工复核。

部分证据缺失时，展示已发现的差异并保留待核对。商家排除清单尚未独立核实时，未发现差异也不能判定整场一致。读取任务完成只表示已取得报告。

按活动逐项对照档期、启用状态、会员范围、每天生效时段、各开关、优惠类型、逐档门槛与优惠、商品范围和货号集合。列出预期值与实际值，分开显示缺失、多出和不一致。指定货号需核完全部分页及排除项。遇到错店、登录失效、翻页中断、缺字段或未核实单位，保留已取得的证据和差异，整场标为待核对。恢复时先核原活动、原版本和采集范围，防止把不同时间的配置拼成完整结果。

### 四、复核历史、统计和回退

本地只读报告不创建任务。中台按原任务保存复查报告，工作台展示本场最近 10 份已完成报告。确认、请求、领取和回传在 Core 留有审计。常规促销读取未接入通用派发和管理中心业务结果统计，不能从审计次数推算复查成功数。优惠券仍沿用原任务和[复查统计范围](ADMIN-COVERAGE.md)。

验收时用同一份已确认标准分别核对完全一致、仅一个开关变化、漏掉中间一档、相同商品数但替换一个货号、末页未取全五种情况。再修改标准生成新版，确认历史任务依旧能还原当时的依据和差异。

本地预览可回退本次工作台与 P3 变更，保留其他预览。后续如需停用，先暂停新增常规促销任务，核实在途执行、占用、未知回执和归档，再退至能读取已有版本与任务的兼容版本。无法兼容时前向修复，不清历史或删除账本。真实权限、商家全量采集、异常恢复、管理读回和回退效果须在获准环境分别验收。
