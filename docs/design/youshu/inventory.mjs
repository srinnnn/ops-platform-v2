// Only pair a complete ordered export with one unambiguous report component.
function pairedFields(report) {
  const columns = report.export_fields ?? []
  const widget = columns[0]?.parent_candidates[0]?.widget_id
  if (widget == null) return []
  const fields = report.model_fields.filter((f) => f.widget_id === widget)
  return columns.length === fields.length &&
    columns.every(
      (f, i) =>
        f.position === i &&
        f.parent_candidates.length === 1 &&
        f.parent_candidates[0].widget_id === widget &&
        fields[i].position === i &&
        f.name === fields[i].name,
    )
    ? fields
    : []
}

export function rowsFor(report, layer) {
  const pairs = pairedFields(report)
  const fields = report[layer + '_fields'] ?? []
  const widgets = new Map(report.widgets.map((w) => [w.id, w.title]))
  // Repeated chart titles and model names may refer to different source positions.
  const identity = (f) => JSON.stringify([f.name, widgets.get(f.widget_id)])
  const frequencies = new Map()
  if (layer === 'model') {
    for (const f of fields) frequencies.set(identity(f), (frequencies.get(identity(f)) || 0) + 1)
  }
  return fields.map((field, i) => {
    const model = layer === 'model' ? field : layer === 'export' ? pairs[i] : null
    const widgetTitle = model && widgets.get(model.widget_id)
    const idx = model ? pairs.indexOf(model) : -1
    let group = '页面第 ' + (field.position + 1) + ' 项'
    if (layer === 'export') group = field.group_label
    if (layer === 'model') {
      group = widgetTitle || '组件 ' + field.widget_id
      if (frequencies.get(identity(field)) > 1) {
        group += ' · 字段 ' + (field.widget_field_id ?? field.id)
      }
    }
    return { report, field, model, group, layer, idx }
  })
}

// A label, model number or column letter alone cannot identify a mapping.
export function keyOf(brand, row) {
  const { report, model } = row
  return [brand, report.platformId, report.id, model.widget_id, model.widget_field_id ?? model.id].join('/')
}

// An inventory contains one current snapshot and its own revision history per platform.
export function summarize(snapshots, copies, brands) {
  const platforms = new Map()
  for (const snapshot of snapshots) {
    const id = snapshot.platform_id
    if (!platforms.has(id)) platforms.set(id, { ...snapshot, versions: [] })
    platforms.get(id).versions.push(snapshot.catalog_version)
  }
  const sources = [...platforms.values()]
  const reports = sources.flatMap((source) => source.datasets)
  const models = reports.flatMap((report) => rowsFor(report, 'model'))
  const references = brands.flatMap((brand) =>
    models.flatMap((row) => {
      const item = copies[keyOf(brand, row)]?.at(-1)
      return item ? [{ brand, row, item }] : []
    }),
  )
  return {
    sources,
    reports,
    references,
    versions: sources.reduce((n, s) => n + s.versions.length, 0),
    modelIds: sources.reduce(
      (n, s) =>
        n +
        new Set(s.datasets.flatMap((d) => d.model_fields.map((f) => f.model_field_id)).filter((id) => id != null))
          .size,
      0,
    ),
    mappedFields: new Set(references.map(({ row }) => keyOf('', row))).size,
  }
}
