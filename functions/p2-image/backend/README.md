# 当前运行入口

2026-11-10：请优先阅读 [本地交付与装配说明](deployment/LOCAL_DELIVERY.md)。下方为来源项目历史说明；脚本中的旧路径、域名和登录配置不可直接当作本仓部署方案。

# DAM 工作台

`D:\dam` 是本机完整项目目录。2026-11-03 已将服务器当前运行版本的程序与静态页面同步回此目录，并核对服务器源码与运行容器，二者一致。来源及镜像标识见 `SYNC_ORIGIN.json`。

此前本地开发和部署使用过 `D:\gpt\dam-workbench-github` 及多个增量发布目录，因此更新没有合并回 `D:\dam`。本次补齐统一登录支持、多品牌校验、图片管理、向量库状态页面和导出等相关改动。

## 本地启动

双击 `启动工作台.bat`，浏览器访问 http://127.0.0.1:8766/ 。脚本使用 `D:\python\python.exe`，日志在 `image_naming_ui/data/logs/local-startup.log`。启动时如有旧版 DAM 占用端口，会提示先关闭旧进程。

命令行调试：

```powershell
& D:\python\python.exe D:\dam\image_naming_ui\launch.py --host 127.0.0.1 --port 8766
```

`launch.py` 设置本机商品表、模型、数据和 DAM 接口配置路径，然后调用与服务器一致的 `server.py`。本地仍使用原有商品表、图片、模型、品牌配置和数据库。服务器业务数据不在这次同步范围内。

本地独立运行沿用原来的本机访问模式。中台统一登录由服务器环境启用；本地不会复制服务器登录密钥，也不会自动连接服务器账号库。需要接入统一登录时，须在对应运行环境配置 `PORTAL_SSO_URL` 和服务密钥。

## 目录和入口

- `image_naming_ui/server.py`：主服务；`image_naming_ui/dist/`：静态页面。
- `/`：工作台；`/admin/`：图片管理；`/admin/vector-status/`：品牌向量库状态。
- `dam_control_center/`：随项目提供的 DAM 接口控制端程序；本机接口配置继续读取 `D:\宝尊\dam_control_center\dam_control.local.json`。
- `image_naming_ui/data/`：本地运行数据；`models/`：本地模型；`brand_profiles/`：本地品牌映射。
- `deployment/`、`Dockerfile`、`compose.yaml`：部署工具与服务器配置。`compose.yaml` 使用服务器环境变量，不是 Windows 本地启动方式。
- 旧版部署说明和环境访问资料保存在源仓历史。

## 更新和部署

后续开发统一在此目录进行。先验证代码，再通过 `deployment/package.py` 打包、备份服务器源码并按现有服务器配置发布。只更新程序时，不上传旧数据包覆盖服务器数据目录，也不以本地默认配置替换线上 `.env` 和中台服务密钥。

2026-11-03 本次操作只更新本地程序，未重新部署服务器。同步前原文件备份、服务器源码快照及差异清单位于 `D:\dam-sync-backups\20261103\`。历史操作手册见 `DAM工作台使用手册.md`，其中单机版页面和部署描述以本文为准。
