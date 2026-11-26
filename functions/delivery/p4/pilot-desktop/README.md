# P4 员工端复查组件

本包用于 ANF/HCO 活动复查和 BAPE 价格核验，包含 P4 领取任务程序和 BAPE 本机代理。需要已批准的 V24 Windows x64 CPython 3.12 运行环境。安装包另行核对发布方给出的 SHA-256，再解压到固定目录。校验运行环境并导入组件时无需登录、配对、连接员工端或读取业务文件。

包名含 `with-runtime` 时，先在解压目录运行 `& .\v24-runtime\runtime\python\python.exe -I -S -B .\run.py check`。内置部分只提供 Python 运行环境和依赖。BAPE 员工另外安装品牌工具集中的 V24 应用。

```powershell
$approvedRuntime = 'C:\Approved\P4Runtime'
$pythonExe = Join-Path $approvedRuntime 'runtime\python\python.exe'
& $pythonExe -I -S -B .\run.py --runtime $approvedRuntime check
```

由管理员分别提供运行环境的 `runtime/python`、`vendor` 和原始 `package-manifest.json`。ANF/HCO 可使用仅含这三项的受控安装，BAPE 另由品牌工具集提供正式 V24 Lite。启动取用安装目录中的固定 Python 并校验运行环境和依赖清单。店铺规则、操作员配置、浏览器用户目录和凭据由授权流程单独提供。

## 从 Portal 在当前电脑运行

安装脚本为当前 Windows 用户注册 P4 的网页启动链接。管理员或工具安装人员提供受信任的 Portal HTTPS 地址。内含运行环境的包使用以下命令，分离包再传 `-Runtime $approvedRuntime`。

```powershell
.\Install-P4ReviewLink.ps1 -PortalOrigin $approvedPortalOrigin
```

先启动品牌本机工具。ANF/HCO 默认回环端口 8765，BAPE 回环代理默认端口 18769。员工端从受控环境读取 `P4_ANF_LOCAL_TOOL_BEARER` 或 `P4_BAPE_LOCAL_TOOL_BEARER`，分别匹配该电脑本机适配器的凭据。工具安装方式与店铺登录沿用品牌的本机流程。

在 Portal 中打开有权限的原任务，点击「在本机开始复核」。助手在浏览器中打开 Portal 的本次任务授权页。确认后由 Core 签发短期资源凭据，助手按该任务取得 Core 租约并执行。工号和品牌、应用权限来自 Portal 登录会话。另一台电脑准备好本机工具后采用同一流程，无需人工登记其设备编号。

Core 凭据从进程内存取得，启动链接、注册表和恢复日志仅含非凭据配置或任务元数据。新入口在有效期结束、Core 拒绝授权、任务完成或需要核对时退出。原任务如果仍由另一台电脑执行，核心租约继续排他，存在待核对结果时保留当前任务和本机日志。

复核结束后，助手用同一次租约查回已归档结果，等待 Core 确认结束事件。若等待复核停止或清理证据，Portal 保留原任务及业务结果，助手保留本机回执以便核对。

## 原有已登记设备模式

保留以下手动启动方式供已部署的执行端使用。

## ANF/HCO

在已批准的 ANF/HCO 本机工具运行后，使用管理端已发放的设备身份和本机工具访问凭据启动 worker。兼容工具需提供 `GET /api/daily-capabilities`、工作簿导入和复查接口、`GET /api/p4-standards/{workbook_id}`，以及 `/api/p4-archive/workbooks/{workbook_id}` 和 `/api/p4-archive/runs/{run_id}`。工具端 `ANF_P4_ARCHIVE_TOKEN` 和 worker 端 `P4_LOCAL_TOOL_BEARER` 必须由管理端以相同值分别注入进程。已有 ANF/HCO Sort065 本地包需要更新为兼容构建。

```powershell
& $pythonExe -I -S -B .\run.py --runtime $approvedRuntime worker --root $journalDir --local-origin $localOrigin
```

`$journalDir` 是员工机受控的恢复目录。`$localOrigin` 是本机工具的 `http://127.0.0.1:<端口>`。每个品牌应用使用管理端发放的一套设备身份，包含 `P4_DEVICE_ORIGIN`、`P4_DEVICE_BRAND_ID`、`P4_DEVICE_APPLICATION_ID`、`P4_RESOURCE_ID`、`P4_RESOURCE_GENERATION` 和 `P4_DEVICE_BEARER`。两个品牌使用各自的授权配置与设备注册。手动启动入口直接使用已有登记和受控凭据。

## BAPE

先用获批 BAPE V24 SIT 完整发行目录启动本机代理。代理保持 V24 的发行校验，只监听回环地址。管理员提供独立的代理状态目录和获批店铺参数，向代理和 worker 分别注入相同值的 `P4_LOCAL_TOOL_BEARER`。首次启动后，在代理停止时把设备管理员批准的导出契约和证据放在专用状态目录的 `runtime/price-browser/`，再启动代理。材料缺失或店铺不符时，代理拒绝连接浏览器和提交核验。状态确认可用后，再用 BAPE 的设备身份和同一个回环地址启动 worker。

```powershell
& $pythonExe -I -S -B .\run.py --runtime $approvedRuntime bape-sidecar --release $bapeRelease --state-dir $sidecarState --shop-id $approvedShopId --shop-name $approvedShopName
```

默认本机端口为 18769。安装检查只导入 P4 入口和已批准运行依赖。员工试点还需要 Core 接受设备身份和租约、允许相应品牌应用的操作，并已有授权的店铺资产及浏览器环境。

## 本机工具的停止证明

短期任务启动前，助手核对 P4 已配置的信任范围和当前电脑的本机工具能力。ANF/HCO 使用支持回执的品牌工具。BAPE 使用已批准的 V24 SIT 发行包及配置受控签名的新版侧车。已登记执行端可以继续通过原入口运行。工具结束本轮浏览器操作后签发停止证明，助手转交 P4 核验。等待工具关闭时，助手继续核对原任务并保留结果。
