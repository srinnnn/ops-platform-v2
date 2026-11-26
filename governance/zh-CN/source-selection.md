---
document_id: OPS-PLATFORM-V2-SOURCE-SELECTION
version: 1.0
---

# 来源选择与回退

<a id="sources"></a>

## 来源决定

[来源登记](../source-refs.json)记录所选分支和开放 PR。[历史登记](../source-history.json)列出盘点时的远端分支、标签、指向不同版本的本地分支头及源 PR 提交。作者及父提交保存在原始 Git 对象中，可从源仓或隔离镜像按 SHA 查回。历史发布包、现场配置和业务数据保存在原受控位置。

| 源仓 | V2 处理 |
| --- | --- |
| ops-platform-docs | ADAPT 已批准的 ADR-024 和 V2 治理。历史决定可查[决策记录](https://github.com/srinnnn/ops-platform-docs/pull/32)及原文档中心。 |
| ops-portal | MOVE 所选 Portal 分支到 `frontend/`，将 PR 5 中 P2 界面迁入 `frontend/modules/p2-image/` 供装配测试。Portal 入口启用前须验证授权和 CSRF。 |
| ops-core | MOVE 主线 Go 模块至 `backend/`。ADAPT 隔离 CI 配置，保留正式运行原有检查。 |
| ops-p1-data | MOVE 所选 P1/P4 共享分支至 `functions/`。其他活跃 P1 候选和独立应用保留在原历史中待核。仅迁入 PR 14 新增的 P3 预览文件，其余删除不在本次导入范围。 |
| ops-p2-image | MOVE PR 4 的后端至 `functions/p2-image/`，保留 Core 访问契约。 |
| ops-p3-config | KEEP 原设计和文档基线。可运行的预览候选来自共享仓。 |
| ops-p4-review | KEEP 原设计和文档基线。可运行的复查应用来自共享仓。 |

共享仓 PR 16 的 ANF/HCO 日报候选单独迁入 `functions/p1_anf_daily/`。四项合成工作区测试通过；两品牌的运行凭据、Core 授权和 Portal 路由待验收。ANTA、Rituals、Columbia 的旧分支含已回退代码或外部运行依赖，按原 SHA 保留。ANTA 的官方表派生目录和已打包插件保存在原受控位置。

<a id="rollback"></a>

## 切换前后的恢复

V2 功能分支没有切流权限。切换前沿用原仓和各环境现有入口。被退回的迁移可用功能分支的新提交回退。保留源引用、待合 PR 和未提交的工作树供比对。经授权部署后，单独将受影响目标恢复到该环境上一个**已验证**的镜像摘要及配套配置。核对健康、员工授权、数据兼容及审计回读后恢复流量。兼容性或旧摘要未知时暂停切换。数据库操作依各自批准的恢复流程执行。
