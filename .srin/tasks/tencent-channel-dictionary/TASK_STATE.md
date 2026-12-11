# 腾讯有数渠道字典补齐

进度：55%（实际字段来源、独立导出结构、新版本/接口/页面、本地完整交付基线及两轮独审通过；主线CI、公司交付与SIT待核）。

目标：按原后台916的两个页签与用户24列导出补齐真实依据，不按品牌展示，不编模型ID/定义/公式，不覆盖旧版本。

已核：Chrome身份有效，真实916 getReport HTTP200但body code500/data null，当前无iframe或模型配置；Ego未共享Chrome登录，不要求用户重新扫码。用户导出24列与截图二级渠道明细表结构一致，仅保存列名/顺序/摘要，无业务行。BBI64列订单SKU/OMS/WMS来源未证实，不加入平台字段。

方案：新不可变资料版本追加独立export_fields/导出列计数，旧UI399/模型310/空名6不变；原v1原字节保留；模型/统计口径及BBI来源继续待核，不把导出证据伪装成后台配置。

分工：Root证据/生成器/新catalog/集成与交付；backend仅DTO/校验及独立测试；sources仅Portal导出字段展示/搜索及测试；不触Functions/客户端/HA配置/业务任务。全部按当前新树main02f37建立，不动旧树AF状态。

门禁：先冻结真实证据→实现与本地测试→独审/来源/PR→必要构建与SIT。后台500未解除之前不能声称两个页签完整配置或全口径通过。

本地实绩：生成器3项通过；字典Core专项1.474s/OpenAPI1.176s，成品OpenAPI生成后专项0.871s；Portal专项15项通过，types/build通过；治理及模块边界通过。独立两轮实际Diff复审无阻断，第二轮仅契约与文案差量。v1 SHA1ebdaa…ff61a不变；v2SHA fd6ea165681dfd4c009c0870342684187852ed6f38b57697fc1cf32dd9e2059d；coverage只加export24，未改变399UI/310model/6空名。

非必需历史全套本机go test ./...实际失败（未标通过），已看见缺公司受控bee-sit.json及历史Columbia断言等；不伪造公司配置或为本任务修改历史业务断言。正在按项目原verify-company-base.sh精确选集+baseplatform执行本次所需完整基线回归，原失败与新目标分开记录。

工具现场：Ego26因不共享Chrome登录已关闭，不要求再扫码；Chrome原有数tab2实际登录有效，916加载返回500；无登录票据、业务数据或账号值入库。新树frontend/frontend/node_modules是指向旧字典树依赖的Junction，仅复用现有依赖，禁止递归清理指向目标。

原项目baseplatform精确全基线选集在D盘临时文件目录实际通过：54.86s，Core50.560s，全部包成功。首次相同目标因C盘仅约111MB空闲导致链接器磁盘空间不足；仅将GOTMPDIR切至现有D盘后完成，不改测试/业务配置或清共享缓存。types/build及15项前端专项通过。两个原失败不伪装为通过；正确交付选集与原日志独立保留。

固定产品source c05b996249da74ce0e3841f88cf376349b7ed7f9；prepare-candidate新1800条+历史772条SOURCE_ONLY通过，release_state仍PENDING无新构建通过声明；来源检查器9项通过。公司Core/Portal仅本地候选准备，尚未push/MR/构建；GitLab目标与hook节点正在只读核对，后续精确记录。模型及BBI来源仍外部待核，不因当前本地实现而称全口径完成。
