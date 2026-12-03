export const cockpitPages = {
  feedback: {label:"员工反馈",title:"员工反馈",eyebrow:"FEEDBACK",subtitle:"查看员工的使用问题和改进建议，回复处理进展。",columns:[]},
  "dictionary": {label:"数据字典",title:"数据字典",eyebrow:"FIELD DICTIONARY",subtitle:"按品牌查看字段来源和业务口径。",columns:[]},
  "overview": {
    "label": "综合驾驶舱",
    "title": "综合驾驶舱",
    "eyebrow": "PLATFORM OVERVIEW",
    "subtitle": "全平台运行健康与业务经营概况，异常优先，支持逐层下钻。",
    "columns": [
      "品牌",
      "状态",
      "任务量",
      "已完成",
      "失败",
      "UNKNOWN",
      "活跃员工",
      ""
    ]
  },
  "brands": {
    "label": "品牌运营",
    "title": "品牌运营分析",
    "eyebrow": "BRAND OPERATIONS",
    "subtitle": "从全品牌横向对比，下钻到单个品牌的使用、任务和异常情况。",
    "columns": [
      "品牌",
      "状态",
      "任务量",
      "完成率",
      "失败",
      "UNKNOWN",
      "活跃员工",
      "详情"
    ]
  },
  "business": {
    "label": "业务运行",
    "title": "业务运行分析",
    "eyebrow": "BUSINESS OPERATIONS",
    "subtitle": "统一观察 P1–P4 任务规模、终态、异常和趋势，同时保留各业务域原生状态。",
    "columns": [
      "业务域",
      "任务量",
      "已完成",
      "待执行",
      "失败",
      "UNKNOWN",
      "数据覆盖",
      ""
    ]
  },
  "system": {
    "label": "系统监控",
    "title": "系统运行监控",
    "eyebrow": "SYSTEM OBSERVABILITY",
    "subtitle": "服务、节点、API、数据库、调度和基础设施运行状态。",
    "columns": [
      "时间",
      "服务",
      "异常类型",
      "严重程度",
      "关联 ID",
      "状态",
      ""
    ]
  },
  "security": {
    "label": "安全与审计",
    "title": "安全与审计",
    "eyebrow": "SECURITY & AUDIT",
    "subtitle": "管理员操作、员工行为、执行审计和异常事件的统一查询入口。",
    "columns": [
      "发生时间",
      "事件类型",
      "操作者",
      "品牌 / 应用",
      "操作对象",
      "结果",
      "关联 ID",
      ""
    ]
  },
  "employees": {
    "label": "员工管理",
    "title": "员工管理",
    "eyebrow": "EMPLOYEE & ACCESS MANAGEMENT",
    "subtitle": "管理员工账号状态、角色，以及品牌和 P1–P4 模块授权。",
    "columns": [
      "员工",
      "账号",
      "账号状态",
      "角色",
      "品牌授权",
      "模块授权",
      "最后活动",
      ""
    ]
  },
  "efficiency": {
    "label": "效率分析",
    "title": "效率分析",
    "eyebrow": "PRODUCTIVITY ANALYTICS",
    "subtitle": "量化自动化为业务节省的真实人工时间，区分机器运行时间与员工实际投入。",
    "columns": [
      "操作项目",
      "品牌",
      "业务域",
      "人工基准",
      "机器耗时",
      "人工介入",
      "单次节省",
      "样本数",
      ""
    ]
  }
} as const;
