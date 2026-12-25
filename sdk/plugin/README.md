# @ops-platform/plugin-sdk

供 Chrome 120 及以上的 Manifest V3 扩展使用。保留本人在中台确认登记、设备心跳、暂停、恢复、解除登记和安装版本核对。设备在线仅表示已收到中台的心跳回执。业务授权、采集、任务执行和业务结论均由各自的原流程处理。

## 接入

在包源码目录执行 `npm pack --offline --ignore-scripts`，在扩展项目中用 `npm install ./ops-platform-plugin-sdk-0.2.0.tgz` 安装本地包。运行时无第三方依赖，无需安装脚本。保留 0.1.0 的四个导出及默认行为，新增 `installPortalBridge` 和 `createSiteAccessClient`。

直接加载扩展时，将包内的所有 `.mjs` 文件和 `portal.js` 原样放入扩展的 `sdk/` 子目录。保留原扩展的三段式版本号和选项页。下面是宿主清单所需字段的示例，宿主已有同类配置时合并到原入口。

```json
{
  "manifest_version": 3,
  "name": "员工数字工作站",
  "version": "1.0.0",
  "minimum_chrome_version": "120",
  "permissions": ["alarms"],
  "host_permissions": ["https://rscsiyu-sit.baozun.com/*"],
  "background": {"service_worker": "worker.mjs", "type": "module"},
  "options_ui": {"page": "options.html", "open_in_tab": true},
  "content_scripts": [{
    "matches": ["https://rscsiyu-sit.baozun.com/*"],
    "js": ["sdk/portal.js"]
  }]
}
```

服务工作线程 `worker.mjs` 在顶层同步注册监听。使用默认参数时读取当前扩展的 `chrome`。只启用一个设备管理入口，避免同一扩展同时运行两个登记流程。

```js
import {installWorker} from './sdk/index.mjs'
installWorker()
```

在原有扩展选项页的模块脚本中调用客户端。仅在本人明确发起操作后调用相应方法。每次用新回执更新状态，切换使用人时立即隐藏上一份结果并取消尚未确认的操作。

```js
import {createDeviceClient, checkRelease} from './sdk/index.mjs'

const device = createDeviceClient()
let current = await device.view()
const stop = device.onChange(() => {
  current = undefined
})
window.addEventListener('pagehide', stop, {once: true})

async function connectOnRequest() {
  if (current?.mode === 'empty' || current?.mode === 'approving') {
    current = await device.connect(current.handle)
  }
}
async function refreshOnRequest() {
  current = current?.handle ? await device.check(current.handle) : await device.view()
}
async function checkVersionOnRequest() {
  return checkRelease()
}
```

## 装配采集模块

在仓库根目录运行 `python frontend/tools/package-review-extension.py` 生成公共壳。加上 `--modules assembly.json` 可装配一份统一安装包。复核时用相同的参数加 `--check`。相对目录从清单所在目录解析，入口和内容脚本均须列入 `files`。装配命令会替换下载目录中经摘要核实的上一版安装包和对应清单。公共分支只提交不带模块的版本。

```json
{
  "version": "0.3.1",
  "modules": [{
    "namespace": "demo_site",
    "root": "demo",
    "entry": "entry.mjs",
    "files": ["entry.mjs"],
    "optional_host_permissions": ["https://shop.example.invalid/*"]
  }]
}
```

入口默认导出一个 `CollectorModule`，命名空间与清单一致。装配器生成模块表，后台以 `installWorker(globalThis.chrome, {modules})` 注册。只装配经过审查的本地模块。模块与设备逻辑共用扩展服务工作线程，禁止导入设备内部文件或访问设备存储。处理函数只接收业务请求和标签页编号、来源。未声明 `requiresDeviceBinding` 时不读取登记状态，设为 `true` 时仅允许登记处于 `active` 的设备执行。

```js
export default {
  namespace: 'demo_site',
  sites: [{id: 'demo', label: '示例网站', origins: ['https://shop.example.invalid/*']}],
  async handleMessage({action, payload}, {tabId, origin}) {
    if (action !== 'check') throw Error()
    return {tabId, origin}
  }
}
```

装配器将同一份 `installPortalBridge({origin, namespaces})` 和命名空间清单写入本地内容脚本，公共壳无模块时不监听业务消息。自备内容脚本可在隔离环境中直接调用该函数，保存返回值供卸载时调用。仅同源顶层页面可发送 `OPS_WORKSTATION_RPC_V1`，须带非空字符串 `requestId`、已登记的 `namespace`、非空字符串 `action`。默认 `payload` 序列化后最多 262144 个 UTF-8 字节。页面按请求编号和命名空间匹配 `OPS_WORKSTATION_RPC_RESULT_V1`，模块异常只返回 `MODULE_EXECUTION_FAILED`。

顶层选项页用 `const access = createSiteAccessClient()` 创建客户端，渲染前用 `await access.list()` 读取已登记站点和授权状态。每次读取都会更新该客户端的白名单。站点编号在扩展内唯一，授权范围仅限精确的 `https://<host>/*` 规则。

在本人点击授权的事件处理函数中直接调用同一客户端的 `access.request(siteId)`，调用前不要等待其他异步操作。客户端会同步调用页面的 `chrome.permissions.request`，未列入白名单的站点不会弹窗。弹窗结束后，客户端重新调用 `list()`，以后台核实的 `granted` 为准。可通过 `createSiteAccessClient(runtime, permissions)` 传入页面接口。页面缺少 `permissions.request` 时由后台核实站点并处理请求。

## 回执与恢复

| 方法 | 行为 |
| --- | --- |
| `view()` | 读取本机状态。查看本身不发心跳。距上次确认满 60 秒后不再显示已连接。 |
| `connect(handle?)` | 首次不传标识，打开现有中台下载页供本人确认。待确认时传回当前标识，只重开同一申请。长期登记由本人在中台单独勾选。 |
| `cancel(handle)` | 放弃尚未兑换的申请。兑换结果不明时保留原申请。 |
| `check(handle)` | 核对当前登记。待确认时沿用原申请，连接中先查资源再发心跳，解除结果不明时只查原结果。 |
| `pause(handle)`、`resume(handle)` | 暂停后保留本机登记并停发心跳。恢复后重新核对原设备。不会变更任何业务任务。 |
| `revoke(handle)` | 经本人确认后解除本次登记。回包不明时保留 `revoking`，只能用 `check` 核实。 |
| `clear(handle)` | 登记已失效时只清本机，返回 `cleared`。若服务端已确认解除但本机删除失败，保留 `clearing`，清除成功后返回 `revoked`。 |
| `onChange(listener)` | 使用人变更使原连接停用时通知选项页，返回取消监听函数。其余状态用 `view` 读取。 |

`mode` 表示登记阶段，`state` 表示本次核对结果。只有 `connected` 表示心跳已确认。`approving` 等待本人确认，`offline` 保留登记并由定时器再查，`uncertain` 保留原请求，`restricted` 表示设备受限，`denied` 表示登记已失效，`unavailable` 需要重新读取本机状态。`switched` 隐藏原登记，原使用人回到中台后仍需显式恢复已暂停的连接。`upgrade` 表示扩展版本已变化，核实原登记并解除后方可重新登记。禁止以旧版本发送心跳。

仅允许本扩展顶层选项页操作。当前登记的 `handle` 用于防止旧窗口误操作替换后的设备。待确认时如发生换人，原使用人登录后须重新读取当前标识，并主动重开或核对原申请。兑换结果不明时只能核对。兑换成功后即使关闭选项页，后台仍每 30 秒核对有效连接。

中台顶层内容脚本只通过同源 `GET /api/core/v1/me` 核实使用人，网页事件只触发重新核对。登录自然过期不替本人撤销已批准的长期登记。设备凭据只由后台处理，独立加密存储与旧插件隔离，禁止导入原任务或自动接管原登记。

## 版本核对

`checkRelease()` 读取宿主根目录的 `build.json` 和现有中台的 `/review-extension.json`。仅在宿主属于这条分发渠道时使用。两份清单都须含 `version` 与 64 位小写十六进制 `source_sha256`。其他渠道可对已取得的清单调用纯函数 `compareRelease(installed, remote, runtimeVersion)`。这里的版本是宿主扩展版本，SDK 包独立版本为 `0.2.0`。

`current` 表示版本与摘要一致，`newer` 表示中台版本更高，`older` 表示中台版本更低，`different` 表示同版本内容不同，`unknown` 表示无法核实。SDK 只返回核对结果，不下载、替换或执行远程代码。

## 来源与验证

从仓库提交 `24dd81cf8ab4b02a7a5552c4630a7cb48fec3250` 中现有扩展的 `connection.mjs`、`worker.mjs`、`vault.mjs`、`desk.js` 和 `release.mjs` 提取公共部分，沿用原设备协议及测试环境地址。保留设备状态、心跳两项能力。任务派发、商家网站访问和业务界面均未打包。

在源码目录用 `node --test test/*.test.mjs` 运行合成测试。测试不会登录真实中台，无法代替真实浏览器及目标环境验收。
