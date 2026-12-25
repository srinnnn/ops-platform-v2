# 中台与浏览器插件公共 SDK

两包使用 ESM，附 TypeScript 声明，无第三方运行时依赖。网页 SDK 版本为 0.1.0，插件 SDK 版本为 0.2.0。包版本、浏览器扩展版本和服务端版本分别管理。沿用现有接口和本人权限，不需要安装员工机。

| 使用者 | 包 | 能力和边界 |
| --- | --- | --- |
| 已登录的中台网页 | [@ops-platform/core-sdk](core/README.md) | 读取本人、授权、成员、任务和审计信息，上传、授权下载、设置本人提醒和核实原回执。无任意接口转发 |
| 浏览器插件开发者 | [@ops-platform/plugin-sdk](plugin/README.md) | 注册设备、维持心跳、暂停或恢复连接、解除登记和核对版本。可按命名空间接入采集模块并按需申请站点授权，不接管旧登记和旧任务 |

本次只封装已有能力。业务规则、店铺配置、网站采集器、分发清单和页面都不进入包。服务端始终核实授权、业务输入和最终结果。插件在线、文件传完或收到任务号都不能证明业务通过。

## 离线打包

在仓库根目录使用 Node.js 24 和 npm 11。用本地安装包验证，不需要向外部注册表发布。

```sh
node --test sdk/core/test/*.test.mjs sdk/plugin/test/*.test.mjs
npm pack ./sdk/core --ignore-scripts --offline
npm pack ./sdk/plugin --ignore-scripts --offline
```

在仓外的空项目用 `npm install --offline --ignore-scripts --no-audit --no-fund` 安装上一步生成的两个 tgz 文件。两者可以单独安装。禁止将本地依赖目录、生成包或真实账号资料提交到仓库。

## 复验公共调用

联调用例使用中台现有内存数据库和回环地址测试服务。将下表的两个调用脚本复制到已安装两包的空项目，令相应环境变量指向复制后的绝对路径。在仓外准备 Go 的 `-overlay` 映射文件。文件中的 `Replace` 对象按下表把两个虚拟路径映射到对应测试源码，键和值都填绝对路径。

| 调用脚本 | 环境变量 | 虚拟路径 | 测试源码 |
| --- | --- | --- | --- |
| [consumer.mjs](test/consumer.mjs) | SDK_CONSUMER | backend/internal/core/sdk_consumer_test.go | [consumer_test.go](test/consumer_test.go) |
| [device.mjs](test/device.mjs) | SDK_DEVICE | backend/internal/core/sdk_device_test.go | [device_test.go](test/device_test.go) |

从 `backend` 运行以下测试。

```sh
go test -mod=readonly -overlay="<映射文件绝对路径>" -count=1 -run '^TestPublicSDK(Consumer|Device)$' ./internal/core
```

测试通过实际安装包读回本人的可用应用和任务，拒绝另一位使用人的任务，检查切换人员、成员和权限变化，并从新上传的文件申请下载后逐字核对。插件通过合成的浏览器接口调用已安装的后台模块，核对登记、身份不符拒绝、暂停、恢复、两次心跳和解除后的中台记录。合成环境不能替代有历史数据的账号、实际扩展或公司业务实测。

## 主线核对

正式核验使用独立固定的历史版本建立名称、别名与标识对照表。对目标提交的完整文件树逐项检查，包含测试、文档、隐藏文件、数据库迁移和压缩包。匹配项代表需要核对，缩写可能重名。无法读取的内容和未核验图像不能自动通过。历史测试单无需恢复。当前任务的访问控制、凭据保护和数据库校验均须保留，不能通过清空应用名单、删历史表或放宽校验来消除匹配项。
