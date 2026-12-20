import React from 'react'

const roles = {
  metric_card: '指标卡',
  metric_switch: '指标切换',
  table_header: '表格表头',
  filter: '筛选项',
  metric_switch_candidate: '待核实的指标切换项',
  metric_card_candidate: '待核实的指标卡',
}
const meanings = {
  document_matched: '已匹配官方说明',
  configuration_label_explicit: '只核实了原名中写明的统计范围',
  related_reference: '仅有相关资料，定义待核实',
}
const sourceNames = {
  frozen_baseline: '资料版本清单',
  ui_observation: '后台页面记录',
  source_assessment: '来源核对记录',
  official_document: '官方参考资料',
  model_configuration: '平台字段清单',
  platform_notice: '后台口径公告',
  provided_export_schema: '用户提供的导出表结构',
}

export function Facts({ items }) {
  return (
    <dl>
      {Object.entries(items).map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v ?? '待核实'}</dd>
        </div>
      ))}
    </dl>
  )
}

function Source({ catalog, item, source = catalog.sources.find((s) => s.id === item.source_id) }) {
  if (!source) return <p>来源待核实</p>
  const { kind, origin, path, article_id } = source
  // 只有官方文档可跳转，报表和配置只显示资料中的记录。
  const href = kind === 'official_document' && origin?.startsWith('https://') && path
    ? origin + path + (article_id != null ? '?p=' + article_id : '')
    : null
  return (
    <div className="reference">
      <p>{sourceNames[kind] ?? '来源记录'} · {source.checked_at}</p>
      {href && <a href={href} target="_blank" rel="noreferrer">查看官方资料</a>}
      <p>资料文件：{source.evidence_file}{item?.source_pointer && ' · 位置：' + item.source_pointer}</p>
      <details>
        <summary>来源校验值</summary>
        <p>{source.evidence_sha256}</p>
      </details>
    </div>
  )
}

function Attributes({ value }) {
  return (
    <Facts
      items={{
        字段含义: value.definition,
        单位: value.unit,
        按什么统计: value.grain,
        更新频率: value.refresh_frequency,
      }}
    />
  )
}

function Reference({ catalog, reference }) {
  const definition = catalog.definitions.find((d) => d.id === reference.reference_id)
  if (!definition) return <p>相关资料待核实</p>
  return (
    <details>
      <summary>
        {reference.relation === 'matched' ? '已匹配定义' : '相关资料（未作为字段定义）'} · {definition.label}
      </summary>
      <p>{definition.document_path.join(' / ')}</p>
      {definition.conflict_group && <p className="caution">同名口径存在冲突，未自动采用。</p>}
      <Attributes value={definition.attributes} />
      {definition.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
      <p>原文位置：第{definition.location.html_line}行，第{definition.location.global_paragraph_ordinal}段</p>
      <Source catalog={catalog} item={definition} />
    </details>
  )
}

export function FieldEvidence({ catalog, row }) {
  const { report, field, layer, model } = row
  const { definition, unit, grain, refresh_frequency } = field.attributes
  const parents = field.parent_candidates ?? []
  return (
    <details>
      <summary>查看字段依据</summary>
      <p>{meanings[field.semantic_status] ?? '定义待核实'}</p>
      {!definition && !unit && !grain && !refresh_frequency && <Attributes value={field.attributes} />}
      {layer === 'ui' && (
        <p>{roles[field.role] ?? '用途待核实'} · {field.group_label ?? '分组名称待核实'} · 页面位置{field.position + 1}</p>
      )}
      {parents.length > 0 && (
        <p>
          {parents.length > 1 || (layer === 'export' && !model) ? '所属图表待核实，可能是：' : '对应图表：'}
          {parents.map((p) => p.title + '（' + p.widget_id + '）').join('、')}
        </p>
      )}
      {layer === 'export' && !parents.length && <p>对应图表仍待核实。</p>}
      {field.references.map((ref) => <Reference key={ref.reference_id} catalog={catalog} reference={ref} />)}
      <Source catalog={catalog} item={field} />
      {layer === 'export' && model && (
        <>
          <p>以下资料用于核对整张表的列名和顺序，字段含义仍需单独核实。</p>
          <Source catalog={catalog} item={model} />
        </>
      )}
      {layer === 'model' && (
        <details>
          <summary>查看技术信息</summary>
          <Facts
            items={{
              所属图表: report.widgets.find((w) => w.id === field.widget_id)?.title || '未提供名称',
              字段原始类型码: field.raw_field_type_code ?? '未提供',
              表字段原始类型码: field.raw_table_field_type_code ?? '未提供',
              '物理列 / 类型': (field.physical_column_name ?? '待核实') + ' / ' + (field.physical_type ?? '待核实'),
              取数接口键: field.api_key,
            }}
          />
        </details>
      )}
    </details>
  )
}

const gapNames = {
  字段定义: '字段含义',
  统计粒度: '按什么统计',
  物理键: '原始数据中的列名',
  物理类型: '原始数据的类型',
  页面全部指标覆盖完整性: '页面上的指标是否都已收录',
  全部分组正式名称及字段覆盖完整性: '各分组的正式名称和字段是否已收全',
  分组正式名称和全部字段覆盖: '各分组的正式名称和字段是否已收全',
}

export function ReportEvidence({ catalog, report, query = '' }) {
  const q = query.trim().toLowerCase()
  const notes = (report.report_notes ?? []).filter((note) => note.content.toLowerCase().includes(q))
  if (q && !notes.length) return null
  const unnamed = report.unnamed_configuration_entries
  const unconfigured = report.evidence_status === 'datasource_not_configured'
  const gaps = report.gaps.filter((gap) => !unconfigured || gap !== '当前报表数据源未配置；未取得字段，不表示报表无字段。')
  return (
    <div className="evidence">
      {!q && (
        <details>
          <summary>待核实范围</summary>
          {unconfigured ? (
            <p>这张报表还没设置数据来源。暂时没读到字段，不能据此判断报表里没有字段。</p>
          ) : (
            <p>目前收录的资料可能只涵盖部分字段，具体范围和统计方法仍需逐项核对。</p>
          )}
          <ul>{gaps.map((gap, i) => <li key={i}>{gapNames[gap] ?? gap}</li>)}</ul>
        </details>
      )}
      {!q && unnamed.length > 0 && (
        <details>
          <summary>未命名字段（{unnamed.length}条）</summary>
          {unnamed.map((field) => (
            <div key={field.id}>
              <p>图表编号 {field.widget_id} · 平台字段编号 {field.model_field_id ?? '未提供'}</p>
              <Source catalog={catalog} item={field} />
            </div>
          ))}
        </details>
      )}
      {notes.map((note) => (
        <details key={note.id}>
          <summary>{q && report.name + ' · '}报表口径原文（图表{note.widget_id}）</summary>
          <p>以下是报表原文，仅供参考，未直接用作同名字段的定义。</p>
          {note.warnings.map((warning, i) => <p className="caution" key={i}>{warning}</p>)}
          {note.content.split(/\r?\n/).map((line, i) => <p key={i}>{line}</p>)}
          <Source catalog={catalog} item={note} />
        </details>
      ))}
    </div>
  )
}

export function CatalogEvidence({ catalog }) {
  const { coverage } = catalog
  return (
    <div className="evidence">
      <details>
        <summary>版本与资料依据</summary>
        <p>{catalog.catalog_version} · 内容校验值：{catalog.catalog_sha256}</p>
        <p>
          共 {coverage.candidates} 张报表，收录页面文字 {coverage.ui_occurrences} 条、数据字段 {coverage.named_configuration_occurrences} 条。
          同一个字段在不同位置会重复计入，收录数量不代表唯一指标总数。
        </p>
        {coverage.export_column_occurrences > 0 && <p>另已核对 {coverage.export_column_occurrences} 个导出列名。</p>}
        <p>已获取 {coverage.complete_configuration_reports} 张报表的字段清单。另有 {coverage.unnamed_configuration_occurrences} 条未命名字段，不计入收录数量。</p>
        {catalog.sources.map((source) => (
          <details key={source.id}>
            <summary>
              {sourceNames[source.kind] ?? '来源记录'} · {source.evidence_file}
              {source.article_id != null && ' · 文章 ' + source.article_id}
            </summary>
            <Source source={source} />
          </details>
        ))}
      </details>
      <details>
        <summary>交易口径公告</summary>
        <p>以下是平台公告中的交易口径，未直接用作同名字段的定义。</p>
        {catalog.conventions.map((item) => (
          <section key={item.id}>
            <h3>{item.name}</h3>
            <p>{item.order_basis}</p>
            <p>{item.amount_basis}</p>
            <p>{item.applicability}</p>
            <Source catalog={catalog} item={item} />
          </section>
        ))}
      </details>
    </div>
  )
}
