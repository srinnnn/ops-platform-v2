# 系统集成验收范围 / System integration scope

当前候选未装配旧业务组合镜像，入口脚本会拒绝运行。P1 夹具使用独立的只读测试应用，按店铺、模块和应用核对员工权限及平台任务隔离，不启动专用日报进程，不提供其服务凭据。P3 单独登记只读测试范围，匿名与已授权访问未登记路由均须拒绝。保留[原组合测试要求](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/tests/system/verify.py)。未启动完整组合时不能记为通过。

夹具登记两条已取消的执行记录，先核对员工能查到两条，再按模块、店铺、应用分别及组合筛选，逐项匹配唯一记录。复查草稿创建后再次核对。缺少成员确认或授权有效期迁移时拒绝准备测试数据。

The archived all-in-one image is unavailable on this candidate. The P1 fixture checks scoped Core access using two cancelled executions without a report worker. P3 checks the denial of unregistered previews with and without a grant. The entry script must fail until the full integration environment is available.

## 历史组合的验收条件

以下针对[历史装配](https://github.com/srinnnn/ops-platform-v2/tree/7cb5276b7ccb335e95204a676e12ec134943dd4c/tests/system)，旧版检查结果不能作为当前候选回执。

Portal, Core and Functions are built from the same commit. The containers share an isolated loopback network namespace. Filesystems and processes are independent. Only the Portal HTTPS origin is used for employee requests. Before/after inspection binds the live container identities and image IDs to the source revision.

使用原生 Core 迁移建立全新 SQLite，再登记合成员工、会话和按品牌的授权。用同一员工会话访问 P1 工作区、P2 工作台、P3 只读预览和 P4 复查草稿；拒绝错误 CSRF 后核对 P2 状态，再经授权写入并读回。重复创建 P4 草稿必须返回同一任务，P1 列表保持自己的数据范围。Chrome 从员工工作站进入素材工作台，核查素材服务接口并确认旧页面已关闭。

The fixture migrates a fresh SQLite database with the actual Core CLI and provisions a synthetic member session and scoped grants. Checks cover the P1 workspace, the employee materials workspace, P2 identity and persisted board selection, the P3 read-only preview, and P4 draft persistence, idempotency and domain isolation. Chrome exercises the employee Portal and its same-origin P2 APIs. Receipt logs contain status checks and immutable IDs. Private fixture values stay on the temporary runner.

Functions 的验收镜像采用公共 Debian/Python 依赖，并装配原 P1 worker、P2 Web、P3 和 P4。公司离线镜像、真实 UAC 登录、外部 DAM/模型及生产发布分别验收。本地 HTTPS 验收保留素材服务的接口与健康探针，旧页面及其脚本返回 404。

The integration Functions image uses public Debian/Python inputs and the original P1 worker, P2 web, P3 and P4 implementations. The company offline image, corporate UAC, external DAM/ML and production delivery have separate acceptance requirements. The isolated Portal exposes P2 APIs and local health checks. Retired P2 pages return 404.
