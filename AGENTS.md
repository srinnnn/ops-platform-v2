## 施工规则
1. 你是施工方，主控是 Gemini。开工先读 `governance/specs/<需求编号>.md` 和 `governance/memory/lessons.md`；施工单没写的功能、开关、依赖一律不加；只改施工单列出的模块，要动别的模块先停下报告。
2. 不改 `tests/acceptance/`、`governance/`、`.github/workflows/`、`AGENTS.md`；这些只能由测试/治理机器人提交，CI 会拦截。合流时若本地未提交用快进拉取（`git pull --ff-only`），若已分叉用普通合并提交（`git pull --no-rebase`），严禁对包含锁定文件的提交做变基（`rebase`），以免破坏机器人签名。
3. 验收测试过不去只能改实现；认为测试有错，立即停下，在最后回复里写明哪条测试、冲突点、对应施工单条款。同一问题尝试超过 3 轮仍未过，停下报阻塞。
4. 本机自测只用于试错；放行只认当前提交的 `ci-gate` 和 `review-gate`。
5. 完成后推送到施工分支，最后回复写清：改了什么、本机测试结果、未完成项。
