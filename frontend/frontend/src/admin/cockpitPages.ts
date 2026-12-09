export const cockpitPages = {
  feedback: {label:"问题处理",title:"问题处理",eyebrow:"FEEDBACK",subtitle:"查看员工的使用问题和改进建议，回复处理进展。"},
  "dictionary": {label:"数据字典",title:"数据字典",eyebrow:"FIELD DICTIONARY",subtitle:"查看平台数据集、字段定义和正式资料依据。"},
  "overview": {
    "label": "综合驾驶舱",
    "title": "综合驾驶舱",
    "eyebrow": "PLATFORM OVERVIEW",
    "subtitle": "查看所选时段的派发统计和品牌清单。"
  },
  "brands": {
    "label": "品牌运营",
    "title": "品牌运营分析",
    "eyebrow": "BRAND OPERATIONS",
    "subtitle": "从全品牌横向对比，下钻到单个品牌的使用、任务和异常情况。"
  },
  "business": {
    "label": "业务运行",
    "title": "业务运行分析",
    "eyebrow": "BUSINESS OPERATIONS",
    "subtitle": "统一观察 P1–P4 任务规模、终态、异常和趋势，同时保留各业务域原生状态。"
  },
  "efficiency": {
    "label": "效率分析",
    "title": "效率分析",
    "eyebrow": "PRODUCTIVITY ANALYTICS",
    "subtitle": "查看执行耗时、交付用时和有依据的人工工时统计。"
  },
  "system": {
    "label": "系统监控",
    "title": "系统运行监控",
    "eyebrow": "SYSTEM OBSERVABILITY",
    "subtitle": "查看当前服务状态、数据库连接和已接入的监控数据。"
  }
} as const;
