# PORTAL_WORKBENCH_LAYOUT_V1

DEVELOPMENT，依据用户 2026-11-23 指示。主责 ops-portal，分支 `build/portal-bee-static-build`，基线 `e984cb6`。单人执行。本轮范围为品牌工作台界面。布局和导航参考 [Vben 示例](https://github.com/vbenjs/vue-vben-admin/blob/main/playground/src/router/routes/modules/demos.ts)。沿用 Portal 的 React 页面和品牌资源。

| 验收 | 实际结果 |
| --- | --- |
| A1 · 工作台去除星点 | 本地浏览器实测工作台星场为隐藏状态。欢迎页及其品牌 Logo 回归通过 |
| A2 · 单列目录、折叠、定位及应用跳转 | 本地只读夹具 26 个目录项，实测选中 Nike、收起和展开、进入应用再返回。实际 CSS 视口宽 2543 / 480 均无横向溢出 |
| A3 · 目录状态以 Core 为准 | 超管空目录显示品牌管理入口，普通员工空态和失败状态有定向测试。上海 SIT 用超管会话只读查询 `/admin/brands`，HTTP 200、0 条 |

TypeScript 检查和 4 个文件的 41 项定向测试通过。使用 Core 候选品牌清单在本机渲染布局，应用条目为演示数据。截图 `D:/AI_DEV/artifacts/ops-portal/brand-workspace-preview-20261123/workspace-preview.png`。

G1/G4/G6 已覆盖需求、交互和渲染。G2/G3 沿用原有 API 与权限机制，相关回归通过。LOCAL_BUILD=DEV_PREVIEW，RELEASE_CANDIDATE=NOT_CREATED，SIT_DEPLOYED=NOT_RUN，PRODUCTION_DEPLOYED=NOT_RUN，LIVE=NOT_RUN。API、数据库及开发启动方式无变化。SIT 品牌数据需由 Core 对实际目标库执行导入预检。

## V2 · PORTAL_TOOLS_ADMIN_LAYOUT_V1

用户确认品牌工具集和管理中台沿用工作台布局。本轮为 DEVELOPMENT，主责 ops-portal，基线 `b3fbf0c`，原功能分支 `build/portal-bee-static-build`。中央文档基线 `ebd1452`。复用工作台侧栏、工具栏、面包屑、象牙白配色及原 API。单人交付，共用样式与路由。

| 验收 | 可观察结果 |
| --- | --- |
| A4 · 品牌工具集 | 无星点、无轮播墙。搜索真实返回的品牌，收起再展开保留筛选。选中品牌查看工具状态。准备步骤可展开 |
| A5 · 管理中台 | 无星点，菜单分组与侧栏均可折叠。可直达原有子页，当前页高亮，普通员工不能直接访问。审计保留汇总、趋势、筛选及明细 |
| A6 · 回归与适配 | 桌面及窄屏无整页横向溢出。欢迎页品牌 Logo、原授权和工具版本交互通过回归 |

G1/G4/G6 检查两页的布局与操作。G2/G3 检查目录读取与现有权限回归。接口、数据库及正常开发启动方式无变化。正式构建由公司流水线完成。本轮变更的发布及生产运行未执行。

实测：`pnpm typecheck` 通过，`pnpm test` 26 个文件、211 项通过。Ego 使用实际 Portal 路由及本机只读夹具，在 1440 / 390 CSS 像素宽度验证 A4–A6 的两页布局及无整页横向溢出，实测品牌搜索、选择、准备步骤、菜单折叠及跳转到员工管理。回归测试覆盖非超管直达拒绝、工具版本交互及欢迎页 Logo。StyleSeed 人工代码与截图审查按运营中台、SaaS 列表及现有 Portal 设计变量评分 91/100，已核对工具空态和审计指标窄屏堆叠。工具和审计截图见本机预览产物 `D:/AI_DEV/artifacts/ops-portal/portal-tools-admin-layout-20261123`，数据为演示样例。

LOCAL_BUILD=DEV_PREVIEW；RELEASE_CANDIDATE=NOT_CREATED；SIT_DEPLOYED=NOT_RUN；PRODUCTION_DEPLOYED=NOT_RUN；LIVE=NOT_RUN。下一步为公司构建与上海 SIT 验收。

### 工具集后续修订 · PORTAL_BRAND_WALL_RESTORE

用户于 2026-11-23 确认工具集恢复原版整页，取代上文 A4 对该页的布局要求。验收以 b3fbf0c 的三张准备卡片、品牌筛选器及双行 Logo 墙为准。验证结果见 CHANGELOG 同名记录。
