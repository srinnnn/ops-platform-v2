# PORTAL_LOGIN_BRAND_FIX_V1

- 授权：2026-11-20 用户要求更新实际运行版本，修复登录页缺少品牌 Logo 和多余星场按钮。
- 基线：`05c952814ab4882b6df3fdd7ecbd78fcd8fd3c99`；分支 `build/portal-bee-static-build`。
- 阶段：中央 DEVELOPMENT / Portal GRANTED；本轮按既有公司构建及 SIT 授权交付，不涉及生产。
- AGENT_MODE：SINGLE_AGENT，共享 HeroPage、登录流程与素材组件紧密耦合。
- 范围：复用已有 26 个 Logo 作为匿名登录页展示素材；移除欢迎/登录页右下角暂停、重播和提示文字；保留自动旋转、拖动、键盘和减少动态效果偏好。
- 边界：展示素材不提供 brand_id、权限、应用或可点击业务入口；已登录欢迎页继续读取 Core 授权目录。不修改认证接口、Core、部署钩子或公共流水线。

## 验收

1. 匿名、身份检查中和 HTTP 503 状态均展示 26 个有效 Logo，不读取受保护品牌目录。
2. 星场就绪时也没有暂停、重播按钮或右下角提示；自动旋转与减少动态效果偏好保持有效。
3. 公司登录、重复点击保护、失败重试及已登录品牌授权行为无回归。
4. 本地测试与类型检查通过，开发预览检查桌面与窄屏；不执行本地生产构建。
5. 功能分支同步双远端，公司构建生成与源码绑定的新镜像；实际结果独立记录。

## 当前结果

实现源码 `1a8d5012a738294bc60c4df25677758e1facecb1` 已同步双远端，公司 BEE #7 / 1344357 SUCCESS；SIT 1033788 status=0。26 文件 / 204 项测试与 TypeScript 在本地及公司均通过。Ego 实际 SIT 页面读取到 26 个 Logo（全部资源 HTTP 200）、无工具栏、rotation 持续变化；两个 Pod Ready / 0 重启。开发预览已经停止，保留实际 SIT 浏览器页面。

LOCAL_BUILD=NOT_RUN（用户要求公司生产构建）；RELEASE_CANDIDATE=BUILT_AND_PUSHED；SIT_DEPLOYED=PASS；PRODUCTION_DEPLOYED=NOT_RUN；LIVE=PARTIAL（SIT 界面已验，UAC/Core HTTP 503 仍未解决）。完整版本、产物摘要与限制见 DELIVERY_REPORT 的同日记录。

验收 1–5 已完成对应实现/测试/构建项；欢迎页共享组件移除通过代码及导航回归确认，因真实 UAC 不通，未声称真实登录后欢迎页验收通过。无认证 API 或数据库变更；后续动作是独立定位 SIT 登录服务 503。
