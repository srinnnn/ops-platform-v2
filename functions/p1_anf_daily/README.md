# ANF/HCO 每日报数

`p1-anf-hco-daily-report` 为 ANF 和 HCO 各自运行一个品牌 worker，共享报数程序。员工确认店铺、支付日和文件范围并提交一次。系统校验原表、生成原稿和归档。报告输出为可查看、复制和授权下载的 UTF-8 文字。

文件读取、指标及文本使用原 `anf` 仓库 `7efdc126da88f6e9b6623c608bd614e634c06fbf` 的 `daily_inputs.py`、`daily_trade.py`、`daily_prices.py`、`daily_report.py`。依赖 `domain` 和 `workbooks` 只迁入上述模块调用的原助手函数。退款店铺编码由各品牌的运行环境配置。与历史工具一致，主报用取消前口径，补充本期取消后数据，缺去年退款时取消后同比为暂无。运费计入全店且每订单只计一次，男女装及可选 RP/RL 不分摊运费。金额以 Decimal 计算。报数原稿与原 ANF 客户端手工稿、浏览器采集和旧历史彼此独立。

## 文件模式 API

Portal 在授权品牌页调用 `/p1/{brand_id}/p1-anf-hco-daily-report/api/daily-reports`。受保护接口使用 Core 会话，写请求还校验同源和 CSRF。

| 请求 | 行为 |
| --- | --- |
| `POST` | 需要 `execute` 与 `file.upload`。带 `Idempotency-Key` 和有长度的 `multipart/form-data`，上传原表及下述 `manifest`。 |
| `GET` / `GET /{task_id}` | 需要 `view`。读取员工自己的最近任务或单条任务。 |
| `POST /{task_id}/resume` | 需要执行及文件上传权限。根据 Core 回执取回已提交的原表，继续原任务。仍缺输入时按原幂等键重送同一批文件。 |
| `POST /{task_id}/result/access-authorizations` | 需要 `file.download`，为本人任务上的报数 TXT 申请短期下载授权。 |
| `GET /{task_id}/result?authorization_id=…` | 需要下载权限及有效授权，返回已校验大小和 SHA-256 的报数 TXT。 |

`manifest` 是一个 JSON 文本字段。每个 `slot` 对应一个同名 XLSX 表单字段，允许同类型文件在本期、同期之间复用。示例为本期和去年订单均有、去年取消数据缺失的 ANF 报数。

```json
{
  "report_date": "2026-10-28",
  "confirmed_store": "ANF微信小程序旗舰店",
  "files_complete": true,
  "include_rprl": false,
  "current": {
    "traffic": [{"slot": "current-traffic", "sheet_name": "流量"}],
    "orders": "current-orders",
    "refunds": ["current-refunds"],
    "refund_exported_at": "2026-10-29T10:00:00+08:00"
  },
  "prior": {
    "traffic": [{"slot": "prior-traffic", "sheet_name": "流量"}],
    "orders": "prior-orders"
  }
}
```

HCO 使用 `HCO微信小程序旗舰店`。品牌由服务端路由决定。订单导出缺少可验证的店铺字段时，留存员工确认的口径，`source` 为 `OPERATOR_CONFIRMED_FILES`。退款记录自带店铺编码时校验精确匹配。本期无取消也须提供包含表头的空退款导出。手动选择同期比较日可传 `comparison_date`。两期均可传 `prices: [{"slot":"price","sheet_name":"表名","period_year":2026}]` 和当期 `confirmed_genders`。启用 `include_rprl` 时按原引擎校验价格标签及期间。表单限制为 32 MiB、20 个文件，单文件还受 Core/P1 文件限制。

回复包含 `task_id`、`brand`、日期、`state`、`archive_status`、`report_text` 及两期指标。`PARTIAL` 保留已完成的本期内容并标明同期缺失或校验失败，`FAILED` 显示本期校验问题，不生成报告文本。归档暂时不可用时可读回已创建的任务并恢复。相同幂等键和文件摘要复用原任务，内容变化需使用新键。

## 启动与验证

以包含 P1 固定依赖的 Python 环境执行 `python -m uvicorn p1_anf_daily.worker:create_app --factory --host 127.0.0.1 --port 8003`。另一品牌使用不同端口和独立环境。每个进程配置 `P1_DAILY_BRAND_CODE`、`P1_BRAND_ID`、`P1_DAILY_REFUND_STORE_CODE`、`P1_CORE_ORIGIN`、`P1_PUBLIC_ORIGIN`、`P1_STATE_DIR`，通过服务端环境注入相应的 `OPS_P1_ANF_DAILY_WORKSPACE_SECRET` 或 `OPS_P1_HCO_DAILY_WORKSPACE_SECRET`。`P1_STATE_DIR` 为临时处理目录。Core 需要分别登记品牌、应用和员工动作，各品牌使用独立工作区校验器。

开发分支验证命令为 `python -B -m pytest -q p1_anf_daily/tests`。验证使用合成文件、合成员工及隔离 Core 测试协议。Core 上海 SIT 基线仍待开通此应用的 P1 工作区，Portal、共享镜像接入和员工使用验收待后续联调。真实店铺采集、自动发送、旧历史迁移均未执行。
