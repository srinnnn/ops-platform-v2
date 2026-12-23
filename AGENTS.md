# 中台 V2 开发入口 / Ops Platform V2

<a id="ai-development-workflow"></a>
## AI 开发流程 / Development workflow

每次开工和恢复都核实 GitHub main，按 [规则索引](RULES-INDEX.md) 和 [完整流程](docs/PROJECT_RULES.md) 执行。先看 [平台边界](docs/PLATFORM.md) 和适用模块规则，再核对 [项目事实索引](.srin/MEMORY.md) 及本任务的原始要求、程序状态与回执。事实和历史记录不替代执行检查。

1. 工作树每次新建须经钱陈明确同意，仅限获准仓库、路径和分支。优先回到本任务原工作树。旧目录和主线只读快照不得用于开发、发布或覆盖新规则。
2. 公共插件和共享配置须验证全部受影响品牌，至少两个品牌及一个有真实历史的旧账号。公共弹窗只展示连接、平台和版本更新。复查按完整流程中的十项标准逐品牌核实。
3. 核心计算、共享能力、权限、重要数据和治理改动走完整流程。按计划及实际变更并集判级，只能升不能降。必要的独立审查和真实业务验收不能省略。
4. 验收程序凭同版回执推进。业务交付须有真实 SIT 入口、执行结果和终态读回。仅本机通过、合并、部署或手改状态均无效。
5. 旧规则只保全。启动提醒不阻断只读工作，主线失联时明示未核实。硬约束、判级、状态枚举及核心清单由钱陈决定。事实变更经确认后写入。

沿用 GitHub 工作分支与 PR、三仓对应和分阶段授权。公司服务器终端只读。不得越权写入真实数据、发信、扩权或发布。

### 现有检查入口 / Existing checks

```text
python scripts/check_governance.py
python scripts/check_boundaries.py
python -m unittest discover -s scripts
```

构建命令见 [开发说明](docs/DEVELOPMENT.md)。项目检查和本机验收程序分别执行，任何检查都不能自行授予权限。
