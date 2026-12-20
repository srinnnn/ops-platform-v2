import { rowsFor, keyOf } from './inventory.mjs'
export { rowsFor, keyOf }
import v1 from '../../../backend/internal/core/platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v1.json'
import v2 from '../../../backend/internal/core/platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v2.json'
import v3 from '../../../backend/internal/core/platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v3.json'

export const catalogs = [v3, v2, v1].map((snapshot) => ({
  ...snapshot,
  datasets: snapshot.datasets.map((r) => ({
    ...r,
    platformId: snapshot.platform_id,
    platformName: snapshot.platform_name,
  })),
}))
export const layers = { export: '导出列名', model: '数据字段', ui: '页面文字' }
export const initialReport = 'candidate-17'
export const brands = ['示例品牌甲', '示例品牌乙']
export const column = (i) => String.fromCharCode(65 + i)
export const versionName = (c) => '第 ' + c.catalog_version.split('-').pop().slice(1) + ' 版'

export function matches({ report, field, group, model }, query) {
  return [
    field.name,
    field.attributes.definition,
    model?.model_field_id,
    model?.widget_field_id,
    model?.widget_id,
    group,
    report.name,
    report.section,
  ].some((s) => s != null && String(s).toLowerCase().includes(query))
}

export function exampleRecords() {
  const report = catalogs[0].datasets.find((r) => r.id === initialReport)
  const uv = rowsFor(report, 'export').find((row) => row.field.name === 'UV' && row.model)
  if (!uv) return {}
  return {
    [keyOf(brands[0], uv)]: [
      {
        name: '渠道访客数',
        definition: '在选定时间内访问这个渠道的人数，同一个人只算一次',
        rule: '沿用各渠道的原始人数',
        scope: '仅用于渠道分析，不跨渠道相加',
        version: v3.catalog_version,
        revision: 1,
      },
    ],
  }
}
