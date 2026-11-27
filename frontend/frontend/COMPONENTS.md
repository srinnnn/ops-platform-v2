# 中台组件复用

各组件保持 BAOZUN 绿、蓝、深蓝品牌色，并使用现有 React、Motion、GSAP 依赖。新增界面优先复用以下本地组件。

| 场景 | 本地组件 | 参考或改编来源 |
| --- | --- | --- |
| 登录背景 | `src/auth/GradientWaves.jsx` | [React Bits Gradient Waves](https://reactbits.dev/backgrounds/gradient-waves) |
| 侧栏导航 | `src/layout/StaggeredMenu.jsx` | [React Bits Staggered Menu](https://reactbits.dev/components/staggered-menu) |
| 首页轮换标题 | `src/pages/LayoutTextFlip.jsx` | [Aceternity Layout Text Flip](https://ui.aceternity.com/components/layout-text-flip) |
| 头像与账户下拉 | `src/layout/UserMenu.jsx` | [21st User Profile Dropdown](https://21st.dev/@ravikatiyar162/components/user-profile-dropdown)，参考布局与交互，自行实现 |
| 账户旁电子时钟 | `src/layout/DigitalClock.jsx` | [21st Sliding Number / Clock](https://21st.dev/@ibelick/components/sliding-number/clock)，Julien Thibeaut / Motion Primitives，2026-10-16 查看；仅参考数字滑动设计，使用现有 Motion 独立实现，无新增依赖 |
| 退出、上传等请求按钮 | `src/ui/StatefulButton.jsx` | [Aceternity Stateful Button](https://ui.aceternity.com/components/stateful-button)，由真实请求状态驱动 |
| 品牌项目、数据和图片卡片 | `src/ui/SpotlightSurface.jsx` | [React Bits Spotlight Card](https://reactbits.dev/components/spotlight-card)，使用轻量指针高光 |
| 业务页标题与元信息 | `src/ui/WorkspaceHeading.jsx` | 统一三个业务页的标题、描述、周期和品牌数量布局 |
| 首页指标卡、服务示意卡 | `src/ui/MetricCard.jsx`、`src/ui/ServicePreview.jsx` | [Aceternity Bento Grid](https://ui.aceternity.com/components/bento-grid)，适配真实指标、服务接入状态和品牌色 |
| 工作台品牌切换 | `src/pages/WorkbenchPage.jsx` 的 `BrandProjects` | [Aceternity Animated Tabs](https://ui.aceternity.com/components/tabs)，复用选中底板滑动模式，使用有按下状态的品牌按钮 |
| 多品牌横向浏览 | `src/ui/HorizontalCarousel.jsx` | [Aceternity Apple Cards Carousel](https://ui.aceternity.com/components/apple-cards-carousel)，复用原生横向滚动、边界判断和前后按钮，补充鼠标拖动与键盘浏览 |
| 下载专区品牌巡览 | `src/downloads/BrandDiscovery.jsx` | [React Bits Logo Loop](https://reactbits.dev/animations/logo-loop)、[Aceternity Infinite Moving Cards](https://ui.aceternity.com/components/infinite-moving-cards)，参考无缝循环、悬停暂停、边缘渐隐，自行实现可点击品牌双轨展示 |

`StatefulButton` 接收 `busy`、`loadingLabel`、`icon`，操作进行中禁用重复提交。调用方负责请求与错误处理。

`SpotlightSurface` 使用 `as="a"` 保持业务链接、使用 `as="article"` 展示信息卡；高光只作用于背景，指针移动不改变卡片尺寸和文本布局。触屏保留静态样式，系统开启减少动态效果时关闭过渡。

`workspace-ui.css` 统一指标、图表标题、筛选工具栏、品牌选择、项目入口与资源服务卡的外观。指标卡只展示真实数据，不增加虚构趋势；数据和图片的示意图仅为装饰，服务仍明确标注待接入。

品牌列表渲染全部目录数据，不限制品牌数量。`HorizontalCarousel` 保持单行卡片，支持触屏滑动、触控板、鼠标拖动、左右按钮和方向键 / Home / End；拖动结束不会触发卡片误选。新增品牌无需修改列数，选中底板继续使用原有 Motion 动效。

看板图表、开发进展与数据口径由业务组件维护；组件站点的演示数据、账户操作和远程头像不带入产品。第三方改编来源见 `THIRD_PARTY_NOTICES.md`。

## 一体看板与矩形树图（2026-10-16）

本次查看并比较了 [shadcn/ui Dashboard](https://ui.shadcn.com/blocks)、[Tremor BarList](https://www.tremor.so/docs/visualizations/barlist)、[Progress Bar](https://www.tremor.so/docs/visualizations/progress-bar)、[Aceternity Bento Grid](https://ui.aceternity.com/components/bento-grid) 和 [21st Statistics Card 7](https://21st.dev/@sean0205/components/statistics-card-7)。采用 shadcn 的指标层级与 Tremor 的进度条组织方式，配色遵循本地三色规范，使用现有 React 和本地 CSS 独立适配；未运行它们的 registry 安装命令，未新增 Tailwind、Radix、Recharts 等依赖。

- `dashboard/overview.css` 负责首页一体看板和树图的专用视觉样式；`workspace-ui.css` 保持跨页面的基础组件样式。
- `ui/ProgressBar.jsx` 提供受控进度条，接收百分数 `value`、可读名称 `label` 与 `color`；`null` 以“进度待填”表达，和数值 0 区分。
- `Charts.jsx` 的品牌分布使用垂直堆叠柱状图：共同数值轴、柱顶合计、底部品牌名；P1–P4 从下向上堆叠，柱高和色段高度按原始耗时比例计算。全量品牌在图内横向浏览，焦点会滚入可视区。
- `DevelopmentProgress.jsx` 显示来源进度、状态、已开发品牌和起止日期；用进度条替换大环形图，便于同时阅读多项进展。
- `WorkloadTreemap.jsx` 保留既有面积算法，使用原有三色及其分类衍生色，保留标签与固定详情区。选择由点击或焦点触发，鼠标经过不改变详情；“其他”在图下方以全宽表格展开全部合并项目，手机改为逐条卡片，名称保持 14px，不再挤在侧栏。桌面固定汇总详情高度，手机上下排列。
- 欢迎页按钮使用本地线性 SVG 箭头和独立的粗体中文标签，不依赖字体中的箭头字符。

三主色保持 `#014B7D`（结构）、`#3795D1`（交互）、`#59DC9D`（点缀）；P4 延续既有青色衍生色。外部参考用于布局与交互，不替换品牌配色。

电子时钟显示设备时间换算的北京时间（Asia/Shanghai），不显示时区标签或外框；采用等宽数字、独立的单字高斯模糊与轻位移过渡，冒号留有明确间距，背景以低透明度绿蓝柔光点缀。切回标签页会重新读取系统时间，卸载时清理定时器。窄屏隐藏日期列，减少动态效果时直接更新数字。参考页声明 MIT；本次仅借鉴视觉，未复制 SlidingNumber 源码，也未安装其 react-use-measure 依赖。同步查看 React Bits Counter、Aceternity Flip Words、Uiverse Elements 和 21st 组件目录后，选择时钟示例作为最贴近页眉尺度的参考。

“其他”完整明细使用既有 Motion AnimatePresence 实现高度和透明度进出场，普通色块不触发额外表格；可再次点击“其他”或使用“收起明细”，关闭按钮会把焦点送回原色块。品牌栏只保留原生滚动条与范围导航，删除重复的渐变进度指示。
