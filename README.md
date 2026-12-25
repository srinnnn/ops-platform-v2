# OPS PLATFORM V2.0 · 品牌运营中台

## 公共 SDK

[中台浏览器接口](sdk/core/README.md)和[浏览器插件](sdk/plugin/README.md)可以分别离线打包使用。[接入与验证](sdk/README.md)列出包边界和验收方法。[公共工作站](frontend/README.md)已从创建、派发、模板和下载入口移出专属页面。整仓仍有具体业务实现，主线拆分尚未完成。

## 中台治理与验收

**先治理中台自身，再逐个接入插件和品牌。** 沿用已授权的工作分支和 GitHub PR，构建与测试工作流仅保留手动入口。合入主线前，同一候选版本须在本机通过零品牌、兼容性和全范围回执检查，并通过独立验收与复审。公司 SIT 单独核对真实业务结果。

| 想核对什么 | 从这里开始 |
| --- | --- |
| 谁维护中台，哪些文件可以改 | [中台 Agent 与工作范围](AGENTS.md#core-owner) · [项目记忆](.srin/MEMORY.md) · [首批任务](.srin/tasks/core-governance/TASK_STATE.md) |
| 现有能力、调用方和 SDK 缺口 | [接口与消费者](docs/SDK-INVENTORY.md) · [可机读范围](governance/core-catalog.json) |
| 合并前如何验收，哪些情况会被拦截 | [本机验收与回执](docs/CORE-GOVERNANCE.md) · [边界用例](scripts/test_core_governance.py) · [回执用例](scripts/test_governance_receipts.py) |
| 哪些已经实现，哪些仍待验证 | [整体方案](docs/SDK-GOVERNANCE-PLAN.md) · [管理中心接入清单](docs/ADMIN-COVERAGE.md) |

## 中台和插件怎样配合

| 入口 | 公共职责 |
| --- | --- |
| [中台 SDK](sdk/core/README.md) | 在本人的中台页面读取身份、权限、任务和回执，传输文件并核对下载授权 |
| [插件 SDK](sdk/plugin/README.md) | 设备登记、心跳、暂停、恢复、解除与版本核对 |
| [Chrome 插件下载](frontend/frontend/public/assets/review-extension/Review-SIT-0.2.8-a54143203a5f.zip) | 0.2.8 本地候选，只连接中台和管理本机。不接收或执行品牌任务 |
| [中台服务](backend/docs/API_CONTRACT.md) | 按登录人验证权限，管理组织、任务、文件、通知和审计 |
| [工作站和管理中心](frontend/docs/API_CONTRACT.md) | 根据授权展示目录和结果，员工在下载页自行确认连接 |

P1 数据、P2 素材、P3 配置和 P4 复查属于调用方。业务规则由各项目维护，公共接口无法满足时先说明缺口与影响，由负责人逐项决定。设备在线或文件上传成功只能证明该步骤已完成。

[运行架构](docs/PLATFORM.md) · [验收条件](.srin/tasks/platform-plugin-sdk/REQUIREMENTS.md) · [设计规范](UI.md) · [设计原件](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/docs/design/approved-workspace-admin.html) · [历史进度](https://github.com/srinnnn/ops-platform-v2/blob/7306631645d973796cc2326f08043a47438cc8da/README.md)

## 本地开发与验证

动手改代码前，请先阅读 [AGENTS.md](AGENTS.md) 和 [开发边界说明](governance/zh-CN/foundation-boundary.md)。

### 1. 前端（Portal）
需要 **Node 24** 和 **pnpm 11.19.0**。

```bash
cd frontend/frontend
pnpm install --frozen-lockfile

# 类型检查、测试与构建
pnpm typecheck
pnpm test
pnpm build

# 启动本地开发服务（需按 Vite 配置准备本地 TLS 证书及后端代理）
pnpm dev
```

### 2. 后端（Core）
需要 **Go 1.26**（见 `backend/go.mod`）及本地隔离数据库。
- 详细启动步骤与环境变量见[Core 开发说明](backend/docs/DEVELOPMENT.md) · [Core API 文档](backend/docs/openapi.json)
- 请使用本地隔离配置，不要将 SIT 测试环境凭据复制到本地。

### 3. 开发自测与基础联验

以下命令用于未提交的改动。核对本批已提交的增量时，按[中台治理说明](docs/CORE-GOVERNANCE.md)传入完整的 `--base` 基准。

```bash
python scripts/check_governance.py
python scripts/check_boundaries.py
python -m unittest discover -s scripts
```

Linux 环境下执行基础构建与双容器联验（使用合成身份，不启动历史 `functions`）：

```bash
bash scripts/ci-target.sh frontend --base-platform
bash scripts/ci-target.sh backend --base-platform
# 完整联验（需干净工作树，具体条件见 docs/DEVELOPMENT.md）
bash scripts/base-system.sh
```

更多环境说明见[统一开发与 CI 说明](docs/DEVELOPMENT.md) · [Portal 本地容器](frontend/docs/V2_LOCAL_CONTAINER.md) · [浏览器插件说明](sdk/plugin/README.md)

---

## 开发与协作约定

- **分支归属**　中台维护主线为 `main`。核实既有分支和工作现场后，单项变更经 PR 回到所属项目。品牌长期分支不互并，跨项目通过已批准的 SDK 和版本化制品协作。
- **AI 协作者入口**　接手新功能、模块接入或恢复任务前，必须先读 [AGENTS.md 中的 AI 开发流程](AGENTS.md#ai-development-workflow)、[规则索引](RULES-INDEX.md) 和 [模块任务卡模板](docs/templates/MODULE_DELIVERY.md)，核对远端最新提交与现场状态后再动手，不凭旧快照或演示数据推进。
- **需要负责人拍板的情况**　涉及业务范围或视觉方向调整、权限扩大、真实数据删改、密钥变更、对外通知、非例行费用或新环境发布时，必须先请负责人确认；遇到登录验证（密码、验证码、两步验证）时只请本人完成该步骤。

---

[中台基础验收快照](governance/foundation-baseline.json) · [变更记录](docs/CHANGELOG.md) · [远程交付规范](governance/zh-CN/remote-delivery-policy.md)
