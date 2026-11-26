# Windows 真实插件隔离合成验证

这是显式运行的集成测试，不纳入默认 `p4/tests`。仅使用合成 Core 身份、合成 Excel/PDF/渠道输入、独立临时 Edge 配置和临时 Native Messaging 登记。不会使用日常浏览器 Profile、商家账号或真实后台采集。

准备已验证的 Python 依赖、固定 Core 测试夹具、Node、Edge 和 `playwright-core`，恢复 `p4/runtime-assets.json` 记录的工具资产，并在 `p4/tools/rituals/extension` 执行 `npm.cmd test`、`npm.cmd run build`。Python 需能导入 `p4`、原工具依赖以及 Rituals Native Host 的依赖；不从网络自动安装或替换资产。

```powershell
$env:P4_CORE_HARNESS = '<固定版本本地合成 harness.exe>'
$env:P4_PLAYWRIGHT_MODULE = '<已安装 playwright-core 的 index.mjs 绝对路径>'
python -B -X utf8 -m pytest p4/integration/real_extensions/test_desktop.py -q -s --tb=short
```

哥伦比亚、RAPIDO、Rituals 各自覆盖正常归档和完成回读、启动前过期、关闭整个浏览器后重启。RAPIDO 另测上架后导出复核；Rituals 另测缺一渠道。哥伦比亚使用原 Task 存储和 Pyodide 引擎；Rituals 使用真实内容脚本、扩展后台和 Python Native Host，渠道输入为合成注入。正常用例验证文件上传、操作回执中断后的补传和 Core 授权下载。过期/重启负例要求 UNKNOWN，缺渠道时允许归档当次结果，完整归档保持 PENDING。

Rituals 的测试构建副本注入哥伦比亚公钥，仅用于固定隔离测试 ID；不修改生产 manifest、不签发真实设备身份，也不能将两套相同测试 ID 的扩展同时装载。测试每次只装一套。将来正式安装必须使用各自批准的扩展 ID 与来源登记。

Native Host 登记若已存在，测试直接拒绝，避免覆盖员工配置；结束时只移除仍指向本测试文件的登记。每个测试的 `browser.stderr.log`、`browser.reports.jsonl` 和合成状态保留在 pytest 临时目录。每阶段读取有超时；异常时只结束本测试 Node 及其子进程，不按浏览器进程名称批量结束。

重启后的独立流程必须因未协调的 P4 任务被拒绝，不能仅断言任意错误。扩展页面存在时从当前页面执行 Native 核对，避免依赖重启后可能停止的后台 worker。测试超时属于未通过，不自动重跑直到变绿。

本测试不证明持续租约、原子启动、物理停止、清理、真实身份、跨设备或生产环境验收。相关边界见 `../../validation/LEASE_EXECUTION_REVIEW_20261116.md`。
