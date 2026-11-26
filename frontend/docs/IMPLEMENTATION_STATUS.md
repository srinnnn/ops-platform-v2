---
document_id: OPS-PORTAL-IMPLEMENTATION-STATUS
title: "实施状态与依赖"
version: V0.1
status: REVIEW
created_at: 2026-11-09
updated_at: 2026-11-12
maintainer: "项目负责人实名待核实"
applications: ops-portal
related_adrs: "ADR-019 APPROVED；总体架构以文档中心为准"
---

# OPS_PORTAL_FRONTEND_V1 状态

这是阶段成果，不代表完整计划或M4/M9完成。

| 范围 | 状态 | 解除条件 |
|---|---|---|
| M0源码与契约盘点 | PARTIAL | 源文件hash已固定；原型基线截图/录屏未齐 |
| M1原型迁移 | IMPLEMENTED / UI_PARTIAL | 动效源码与交互测试保留；浏览器像素/连续录屏需补齐 |
| M2身份/品牌 | IMPLEMENTED / LOCAL_PARTIAL | HTTPS合成Core网络通过；浏览器信任开发证书后补正常Cookie登录验收 |
| M3员工/品牌/应用/角色/个人授权 | IMPLEMENTED / LOCAL_PARTIAL | 前端组件及网络边界通过；完整浏览器表单联调待验 |
| 品牌应用开通读取 | IMPLEMENTED / LOCAL_PASS | 正式 V1.1、关系版本与开通状态、独立目录及 Cursor 校验通过 |
| 员工品牌成员读取 | IMPLEMENTED / LOCAL_PASS | 单对象、空关系、代次、有效性和范围校验通过 |
| 员工板块成员读取 | IMPLEMENTED / LOCAL_PASS | 逐板块版本、父关系有效性、分页与范围校验通过 |
| 开通及成员修改 | BLOCKED_CONTRACT | 对应 PUT 的正式批准及初次登记版本规则待核实 |
| 可信身份映射 | BLOCKED_CONTRACT | IT/Core提供可信verified_identity_ref来源 |
| 委托管理员UI | NOT_IMPLEMENTED | 明确其可见目录与管理读视图，不放宽超级管理员边界 |
| 文件 | IMPLEMENTED / LOCAL_PARTIAL | UI上传/读回/授权链接测试；真实NAS未接 |
| 资源/执行/数仓 | PARTIAL | 仅已知id详情；列表/数据集字段与管理契约待Core |
| M5看板 | UI_PRESERVED / BACKEND_NOT_IMPLEMENTED | 数据归属、Excel导入、版本与统计契约确认后单独实现 |
| M5工具包发行 | UI_PRESERVED / BACKEND_NOT_IMPLEMENTED | 发行目录/版本/权限与hash契约 |
| M6-M8 P1-P4 | NOT_IMPLEMENTED | 业务owner确认输入/规则/任务状态与后端契约 |
| M4/M9独立验收与正式候选 | NOT_COMPLETE | 关闭适用接口/UI/集成门禁并独立审核 |

首选Ego浏览器发现本地HTTPS证书未受信任（ERR_CERT_AUTHORITY_INVALID），未绕过。HTTP实验页可读DOM；两次Page.captureScreenshot超时，不能据此声明视觉PASS。随后按Skill允许的缺能力fallback，Chrome DevTools隔离上下文读取HTTP实验页，取得桌面/390px截图及录屏工具回执；390px无横向溢出，双轨transform反向变化。工具保存路径受其workspace限制，录屏未导出到本地artifact，原型对照与完整动效仍未验收。未绕过HTTPS证书限制。

跨仓职责分别是Core API owner、P1-P4业务owner、IT/运维、安全与独立审核人；实名仍待项目核实。当前未修改这些仓库，不能在本仓代签。

LOCAL_BUILD=PARTIAL（构建/组件/隔离网络）；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED=NOT_RUN；LIVE=NOT_RUN。

验证增量：最终前端19文件72测试PASS，TypeScript PASS，Vite生产构建PASS（主包575.65kB/gzip200.43kB，有chunk体积警告未隐藏）；104份原型源文件hash保持，12个关键动效文件归一换行后完全相同。Core合成HTTPS31请求PASS。独立静态审核P1读回失败重复写已修复，新增回归通过。上述测试不是公司集成或业务提效证明。

## OPS_PORTAL_FRONTEND_REMEDIATION_V1

本轮基线8a2d9f67b931ea86d195184b2909f670e468d8fa，分支codex/ops-portal-remediation-v1，仅Portal变更。Core固定依赖0254aeca3edcf2ea475f8f76afb2def7ee9f6ec7，归档验证，不修改或纳入Core工作区变更。

| 本轮范围 | 实际结果 |
|---|---|
| R1品牌状态 | IMPLEMENTED / T2 PASS：目录/授权独立，错误不覆盖；快速切换、迟到、身份变化及重读关闭旧上下文；15测试 |
| R2错误契约 | IMPLEMENTED / T1 PASS：strict boolean retryable、脱敏标识、状态/outcome及中文提示保留；不自动重放；24测试 |
| R3固定Core兼容 | STATIC_REVIEW + LOCAL_SYNTHETIC_NETWORK PASS：47真实HTTPS请求，合成OIDC及隔离存储；不是浏览器或公司链路 |
| R4整合回归 | 19文件104测试PASS，含AuthProvider4、AdminPage13、BrandWorkspace15、API24；TypeScript与Vite构建PASS |
| 动效保护 | STATIC_HASH + COMPONENT_TEST PASS：原型源104/关键动效12；CSS、主题、布局组件、依赖锁未改；仅增加必要状态反馈，完整浏览器视觉/录屏未重验 |
| R5交付/审核 | 功能分支提交、静态包hash和远端SHA由最终交付记录绑定；Draft PR交ChatGPT审核，PENDING_CHATGPT_SECOND_REVIEW |

先补测试再修复：品牌原实现3失败，API原实现4失败；修复后全部通过。交叉只读代码审查未发现本轮新增P0/P1，不代替ChatGPT最终审核。合成文件夹具的旧file.view改为固定Core实际使用的file.metadata.read；初次403失败证据保留，修正后探针通过。网络证据不单独证明票据员工绑定分支，因为异员工还缺少下载动作权限。

主包576.35kB/gzip200.66kB，保留既有chunk体积及依赖use-client指令警告，无顺带升级。README使用方式与DATABASE结构未变化，DOCS_NO_CHANGE；DEVELOPMENT通用流程未变，固定版本与探针覆盖同步到tools/README和API_CONTRACT。

本轮LOCAL_BUILD=PASS（测试与生产构建）；本地服务仅验证期间运行，交付后停止；RELEASE_CANDIDATE=NOT_CREATED；PRODUCTION_DEPLOYED=NOT_RUN；LIVE=NOT_RUN。上表历史M2/M3/UI等缺口不随本轮局部通过关闭；品牌开通/成员读接口仍BLOCKED_CONTRACT，等待Core独立契约PR审核。

## OPS_PORTAL_MANAGEMENT_READ_INTEGRATION_V1

2026-11-11 本批完成三个已批准的管理读取。Portal 基线 `4507d8c1fbdea44c515473b25d75a3a74488efef`，Core 固定提交 `f1c51175a0c5a75b1701a0b9f6ca7d43f0ec6b99`。专项消费者确认批准范围为三个 GET 及 Cursor 台账例外。上节读取阻塞为历史状态，业务修改仍待对应 PUT 正式批准。

| 验证 | 结果 |
|---|---|
| 准入 | 修正后的固定 MANIFEST 与原 validator PASS。Skill 套件 162 项，159 PASS、3 SKIP。 |
| Portal | 23 文件、141 测试 PASS，TypeScript 与 Vite 构建 PASS。 |
| Core 联调 | 63 次真实本地合成 HTTPS 请求 PASS，其中 16 次覆盖三个新增读取。 |
| 隔离与恢复 | 响应范围、账号或品牌切换、迟到响应、拒绝后隐藏数据、错误 Cursor 返回首页和未知 Cursor 不重放均有回归。 |
| 原型 | 104 源文件及 12 关键动效文件校验 PASS，原型交互组件测试包含在全量回归。浏览器动态对照未运行。 |

`LOCAL_BUILD=PASS`。合成 Core 与 Vite 联调进程已退出。`RELEASE_CANDIDATE=NOT_CREATED`，`PRODUCTION_DEPLOYED=NOT_RUN`，`LIVE=NOT_RUN`。独立审核、真实公司 UAC 与真实数据库按各自验收状态记录。

## OPS_PORTAL_FRONTEND_V1_CLOSEOUT

当前 V1 阶段消费 Core `5b97e4b8833ab0283e5fc8e116851d48849206ac`。默认落点、品牌入口、管理读取和文件适配按同一固定版本验收，证据见[交付报告](DELIVERY_REPORT.md)。普通目录 Cursor 的签发与有效期由 Core 决定，Portal 清理已切换查询的旧 Cursor。三个管理读取保留 V1.1 一次性分页规则，未开放三类写入。

公司 UAC、MySQL、PostgreSQL、NAS 均 NOT_RUN。资源与数仓只保留现有已知编号查询。看板后端、工具包发行与 P1–P4 业务仍未接入 Portal。正式候选、部署和 LIVE 未执行。

## PR #7 审查整改

OperationGuard 统一保护管理写入，跨栏目及同一标签页刷新保持待核验状态。已确认写入的恢复使用原记录 GET，UNKNOWN 等待可信核验。固定 Core SHA 保持不变。中央授权登记见 [文档中心 Draft PR #14](https://github.com/srinnnn/ops-platform-docs/pull/14)，中央 main 生效与 Portal 正式合并审批仍待完成。

[交付报告](DELIVERY_REPORT.md)记录已验证范围、浏览器门禁、Core Cursor TTL 和发布前兼容性复核。
