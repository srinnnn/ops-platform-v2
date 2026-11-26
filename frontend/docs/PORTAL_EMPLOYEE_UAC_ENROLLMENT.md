# PORTAL_EMPLOYEE_UAC_ENROLLMENT · V1

历史环境地址已换为保留示例。原始记录留在对应源仓。 / Historical environment addresses use reserved examples. The source repository retains the original record.

开发阶段为 DEVELOPMENT。本轮由用户明确指定 Portal 负责员工管理界面；Core 和平台文档中心只读。基线为 ops-portal 的 `build/portal-bee-static-build`，提交 `f89dbbb`。

复用 `AdminPage` 员工编辑、后台权限检查和现有写入结果核验。管理员定位已有员工，核对只读系统 ID，填实际 UAC 登录名。新增员工时在同一表单输入姓名与登录名。首次绑定由员工本人登录触发，由 Core 验证身份。Portal 仅显示 Core 确认的状态。

| 验收 | 可观察结果 | 验证环境 |
|---|---|---|
| A1 · 已有员工 | 显示原系统 ID。在可登记时填写原样登录名并提交，回读待首次登录状态 | 组件与隔离 Core 通过。SIT 已有记录均已登记或绑定 |
| A2 · 新增员工 | 姓名和登录名一次提交，失败时保留输入 | 组件与隔离 Core 通过。SIT 已核对入口 |
| A3 · 边界 | 已绑定禁止通过普通编辑替换登录名。接口不可用时明确显示状态未知。冲突和结果未知沿用写入核验流程 | 组件与隔离 Core 通过。SIT 已核对已绑定保护 |
| A4 · 真实链路 | 员工通过 UAC 首次登录，列表回读已绑定 | 合成 OIDC 通过。真实首次登录未验 |

使用已发布的 Core `6ec9a47` 提供的员工 HTTP 接口。注册动作沿用员工写入门禁和幂等键，核验时同时读取员工和登记状态。状态接口不可用时保持状态未知，已有员工的登记按钮不出现。现有员工资料和超管设置继续使用独立的操作入口。

本地启动 Vite 和 Core `6ec9a47` 的隔离 SQLite / 合成 OIDC。前端类型检查及 26 个文件的 208 项测试通过。通过 Portal HTTPS 开发代理实测补登记、原子新增、重复登录名回滚、员工首次登录绑定、已绑定保护和普通员工拒绝。本地浏览器因开发证书未信任未完成页面验证。

公司 Jenkins [#11](https://jenkins.example.invalid/job/rsc-1zu_ops-portal/job/build%252Fportal-bee-static-build/11/) 构建源码 `b389d8aac831fd7da10655f04efeb157c3a05c67`，208 项测试通过。容器上下文包 SHA256 为 `bbf23d879a9cf45aa857a81d2828f0040c18f7258fd3fd56ca8e312e010becac`。上海 ACR 镜像 `:b389d8a` 的推送摘要为 `sha256:155c6111c0e2a3f8c6b7ca02a11d7aa12fad9745146e02bb55fc05890280eb41`。

上海 SIT BEE 发布任务 1033942 于 2026-11-20 20:55 完成，两个副本就绪，重启 0 次。浏览器实测新增表单有登录名字段，两条现有员工状态均读回，其中一条待首次登录、一条已绑定。已绑定记录的编辑表单不提供登录名输入。该次验收只读，SIT 实际登记与员工真实首次登录待验。

LOCAL_BUILD=PARTIAL，RELEASE_CANDIDATE=COMPANY_BUILT，SIT_DEPLOYED=PASS，PRODUCTION_DEPLOYED=NOT_RUN，LIVE=NOT_RUN。数据库边界和启动方式无变更。
