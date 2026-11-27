# P4 六套源码完整性复核

> 当前范围更新（2026-11-11）：安踏 POP 已按用户要求排除；RAPIDO 与哥伦比亚的日志组件 C# 源码和 build.py 已补入 p4/tools 各自 native 目录，重新编译和原协议落盘测试通过。当前五套没有本轮已知的关键源码缺口。下面保留补源码前的调查记录，不能再把其中“需要索取”当作当前阻塞。

日期：2026-11-11。重新检查了用户给定的六个原始目录、哥伦比亚的 python_bundle.zip、两个 Git 项目的已跟踪文件，并在当前用户目录搜索相关本机组件源文件。以下“源码存在”不等于已验证整套工具可从源码重建。

| 工具 | 已找到的业务源码 | 本机组件/构建情况 | 需要索取 |
|---|---|---|---|
| ANF056 | ANF/payload/anf 下 Python，静态页面 JS/CSS；launcher.py、install.py、requirements.txt、安装清单也存在 | 有可维护的应用与安装脚本，运行库是正常的预编译依赖；交付目录没有完整开发测试项目 | 当前接入不因业务源码缺失阻塞；建议补原开发测试仓库以扩大回归 |
| 安踏 POP v0.6.2 | extension 下8个 JS 文件可读 | 原生 EXE 内可定位 anta_material_checker 的编译字节码，缺这些模块的 .py、开发测试和打包工程；_internal 中的 .py 是第三方依赖，不等于安踏业务源码 | **v0.6.2 完整开发项目：anta_material_checker、pop_native_entry、collection_price_check、watermark_price、相关测试、依赖与打包/安装脚本** |
| biore-review | Git 仓库中 Python 后端、React/TS 前端、扩展、测试、pyproject、打包 spec/脚本 | 业务、本机服务和构建入口存在；Python/前端回归及构建已本地执行 | 当前未发现本轮所需的关键源码缺失 |
| RAPIDO v1.3.1 | 内层同名目录中的 JS 业务引擎、页面、采集与 Native Messaging 客户端 | RapidoReviewLogHost.exe 只有成品；native/configure.ps1 是注册脚本，不是日志组件实现；未找到对应 .cs/.csproj 或其他源项目 | **RapidoReviewLogHost.exe 对应源项目及构建说明** |
| rituals-price-audit | Git 仓库中 Python 引擎与 native.py、扩展 TS/React、native_host_entry.py、测试、打包脚本 | 本机 Native Messaging 组件实现有源码；Python75项和前端59项及构建通过 | 当前未发现本轮所需的关键源码缺失 |
| 哥伦比亚 v2.5.1 | JS 页面/采集代码；python_bundle.zip 内含原 Python 复查引擎源码，已逐项查看归档清单 | BrandReviewLogHost.exe 只有成品；native/configure.ps1 引用的 native/build.py 和 validation/native-host-build 源工程未随包提供 | **BrandReviewLogHost.exe 对应源项目、native/build.py 及构建说明** |

结论：**安踏缺的是核心复查/助手源码；RAPIDO、哥伦比亚缺的是配套本机日志组件源码。** 不能说“只有安踏有源码缺项”，也不能因为三个 EXE 可以运行，就说三套源码可完整重建。安踏可以从 EXE 编译归档调用原比较引擎做本地合成验证，这只证明当前二进制中的算法可用，不补足可维护源码。

索取建议：优先向安踏开发者要“与 v0.6.2 交付包完全对应的完整开发仓库/源码包”，避免只给扩展目录或运行包。同时向 RAPIDO、哥伦比亚开发者要各自日志组件的源项目，注明要能重新编译生成当前 EXE 的版本。

本轮适配代码保存在桌面 2026-11-11/ops-p4-integration 的 P4-core-integration-v1 本地分支工作区。公共层及代表性真实引擎的39项本地合成测试已通过，但原界面的任务/实际输入标准绑定尚未全部完成，上传门槛未满足；没有推送 P4 或 Core，也未创建 Draft Release。
