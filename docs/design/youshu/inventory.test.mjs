import test from 'node:test'
import assert from 'node:assert/strict'
import { keyOf, rowsFor, summarize } from './inventory.mjs'

function snapshot(platform_id, catalog_version) {
  return {
    platform_id,
    catalog_version,
    datasets: [
      {
        platformId: platform_id,
        id: 'report',
        widgets: [],
        model_fields: [1, 2].map((id) => ({
          id,
          model_field_id: 7,
          widget_id: id,
          widget_field_id: id,
          name: '访客数',
        })),
      },
    ],
  }
}

test('同名、同编号跨平台不合并，历史快照不重复计入，品牌引用互不影响', () => {
  const snapshots = [snapshot('a', 'v2'), snapshot('a', 'v1'), snapshot('b', 'v1')]
  const row = rowsFor(snapshots[0].datasets[0], 'model')[0]
  const copies = {}
  for (const n of [0, 1, 2]) {
    if (n > 0) copies[keyOf(String(n), row)] = [{ revision: 1 }, { revision: 2 }]
    const result = summarize(snapshots, copies, ['1', '2'])
    assert.equal(result.sources.length, 2)
    assert.equal(result.reports.length, 2)
    assert.equal(result.fieldCount, 4)
    assert.equal(result.modelIds, 2)
    assert.equal(result.references.length, n)
    assert.equal(result.mappedFields, n ? 1 : 0)
    assert.ok(result.references.every((ref) => ref.row.report.platformId === 'a' && ref.item.revision === 2))
  }
})

test('导出表头不能仅按同名绑定，整表次序未核对时不显示关联', () => {
  const report = snapshot('a', 'v1').datasets[0]
  report.export_fields = [{ name: '访客数', position: 0, parent_candidates: [{ widget_id: 1 }] }]
  report.model_fields[0].position = 1
  assert.equal(rowsFor(report, 'export')[0].model, undefined)
  report.model_fields[0].position = 0
  assert.equal(rowsFor(report, 'export')[0].model.model_field_id, 7)
})

test('同一报表的同名图表和同名指标在搜索与映射清单里保留可见位置', () => {
  const report = snapshot('a', 'v1').datasets[0]
  report.widgets = [
    { id: 1, title: '排行榜' },
    { id: 2, title: '排行榜' },
  ]
  const rows = rowsFor(report, 'model')
  assert.notEqual(rows[0].group, rows[1].group)
  assert.deepEqual(
    rows.map((row) => row.group),
    ['排行榜（1）', '排行榜（2）'],
  )
  report.model_fields.push({ ...report.model_fields[0], name: '成交金额', widget_field_id: 90123 })
  const secondField = rowsFor(report, 'model')[2]
  assert.equal(secondField.group, rows[0].group)
  assert.notEqual(keyOf('甲', secondField), keyOf('甲', rows[0]))
})

test('同一平台按字段编号计数，名称相同不代表同一字段，报表中重复出现仍逐条收录', () => {
  const source = snapshot('a', 'v1')
  const report = source.datasets[0]
  report.model_fields[1].model_field_id = 8
  report.model_fields.push({ ...report.model_fields[0], name: '访问人数', widget_field_id: 3 })
  const result = summarize([source], {}, [])
  assert.equal(result.fieldCount, 3)
  assert.equal(result.modelIds, 2)
})
