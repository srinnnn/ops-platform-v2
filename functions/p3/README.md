# P3 只读预览 / Read-only previews

公共版本保留[请求校验与只读授权](docs/API_CONTRACT.md)，没有登记项目计算。独立入口仅监听本机。共享入口默认关闭，启用后提供健康检查。未登记的店铺或路由返回 404，授权本身不会创建路由。

The standalone server listens only on loopback. The optional shared listener exposes health when enabled. The public registry is empty. Unregistered previews return 404 even with a valid grant.

## 独立运行 / Standalone checks

在 `functions` 目录使用 Python 3.12 标准库。 / Run from `functions` with the Python 3.12 standard library.

```powershell
py -3.12 -m unittest discover -s p3/tests -v
py -3.12 -m p3 --port 8733
```

测试中的计算仅在单条用例内登记。公共服务不保存快照、不创建任务，不向商家写入。保留项目在独立分支核验计算结果。原有审批和按版本引用要求见[历史契约](https://github.com/srinnnn/ops-platform-v2/blob/bf8927f8fe72a16fd1b1b549c8dee833def3c327/functions/p3/docs/API_CONTRACT.md)。

Synthetic handlers are scoped to tests. No snapshots, tasks or merchant changes are persisted. Check project calculations and approved version references separately.
