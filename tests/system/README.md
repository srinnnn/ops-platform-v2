# 同一提交的系统集成验收 / Same-commit system integration

从干净的功能分支提交运行。使用具备 Git、Docker BuildKit、Go 1.26、Python 3、OpenSSL、Chrome、ChromeDriver 和 sudo/nsenter 的隔离 Linux 验收节点。标准 GitHub Linux runner 通过 PR 作业执行同一命令。

Run on an isolated Linux acceptance host with the tools above. The PR job checks out the exact feature head, then executes:

```sh
EXPECTED_SOURCE_SHA="$(git rev-parse HEAD)" bash tests/system/run-linux.sh
```

三个应用镜像由同一提交构建。Portal 是唯一 HTTPS 入口，路径为 `https://localhost:18443`。Core 服务与 Functions 各业务监听器使用共享网络命名空间的回环接口，三个容器仍有独立文件系统和进程。运行期间容器所在网络与外界隔离。验收开始及结束时读取各容器 ID、镜像 ID、进程、启动状态、重启次数和源码标签，核对整个过程中未替换容器。

Portal, Core and Functions are built from the same commit. The containers share an isolated loopback network namespace. Filesystems and processes are independent. Only the Portal HTTPS origin is used for employee requests. Before/after inspection binds the live container identities and image IDs to the source revision.

使用原生 Core 迁移建立全新 SQLite，再登记合成员工、会话和按品牌的授权。用同一员工会话访问 P1 工作区、P2 工作台、P3 只读预览和 P4 复查草稿；拒绝错误 CSRF 后核对 P2 状态，再经授权写入并读回。重复创建 P4 草稿必须返回同一任务，P1 列表保持自己的数据范围。Chrome 从员工工作站进入素材工作台，核查素材服务接口并确认旧页面已关闭。

The fixture migrates a fresh SQLite database with the actual Core CLI and provisions a synthetic member session and scoped grants. Checks cover the P1 workspace, the employee materials workspace, P2 identity and persisted board selection, the P3 read-only preview, and P4 draft persistence, idempotency and domain isolation. Chrome exercises the employee Portal and its same-origin P2 APIs. Receipt logs contain status checks and immutable IDs. Private fixture values stay on the temporary runner.

Functions 的验收镜像采用公共 Debian/Python 依赖，并装配原 P1 worker、P2 Web、P3 和 P4。公司离线镜像、真实 UAC 登录、外部 DAM/模型及生产发布分别验收。本地 HTTPS 验收保留素材服务的接口与健康探针，旧页面及其脚本返回 404。

The integration Functions image uses public Debian/Python inputs and the original P1 worker, P2 web, P3 and P4 implementations. The company offline image, corporate UAC, external DAM/ML and production delivery have separate acceptance requirements. The isolated Portal exposes P2 APIs and local health checks. Retired P2 pages return 404.
