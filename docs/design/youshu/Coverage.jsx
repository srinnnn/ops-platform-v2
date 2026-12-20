import React from 'react'
import Icon from '../../../frontend/frontend/src/ui/UiIcon.jsx'
import { brands, catalogs, keyOf, versionName } from './catalog'
import { summarize } from './inventory.mjs'

const records = [
  ['ui_fields', '页面标签', 'layers'],
  ['model_fields', '模型字段', 'data'],
  ['export_fields', '导出列', 'download'],
]
const states = {
  complete_single_response: '已取配置',
  unverified: '待核实',
  datasource_not_configured: '未配置数据源',
}

function Branches({ targets, reverse = false }) {
  return (
    <svg className="branches" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {targets.map(({ y, active }, index) => (
        <path
          key={index}
          className={active ? 'connected' : 'inactive'}
          vectorEffect="non-scaling-stroke"
          d={reverse ? 'M0 ' + y + ' C55 ' + y + ' 45 50 100 50' : 'M0 50 C55 50 45 ' + y + ' 100 ' + y}
        />
      ))}
    </svg>
  )
}

export function Overview({ copies, showReports, showBrand, showField }) {
  const { sources, reports, references, versions, modelIds, mappedFields } = summarize(catalogs, copies, brands)
  const links = brands.map((brand) => references.filter((r) => r.brand === brand))
  const stats = [
    ['brands', '收录平台', sources.length],
    ['layers', '报表入口', reports.length],
    ['data', '不同模型编号', modelIds],
    ['history', '资料版本', versions],
  ]
  const total = (key) => reports.reduce((n, r) => n + (r[key]?.length ?? 0), 0)
  return (
    <div className="overview">
      <section className="graph">
        <div className="stats">
          {stats.map(([icon, label, count]) => (
            <div key={label}>
              <span className="stat-icon">
                <Icon name={icon} />
              </span>
              <span>
                {label}
                <strong>{count}</strong>
              </span>
            </div>
          ))}
        </div>
        <div className="graph-head">
          <h2>字典收录与引用</h2>
          <small>报表和字段按各平台最新版统计，品牌映射单独计数。</small>
        </div>
        <div className="map">
          <div className="column">
            <h3>来源平台</h3>
            <div className="nodes">
              {sources.map((s) => (
                <button
                  className="source node"
                  key={s.platform_id}
                  onClick={() => showReports({ key: 'all', title: s.platform_name, reports: s.datasets })}
                >
                  <span>
                    <b>{s.platform_name}</b>
                    <small>
                      {s.datasets.length} 个报表入口 · {versionName(s)}
                    </small>
                  </span>
                  <span className="chevron" />
                </button>
              ))}
            </div>
          </div>
          <div className="links">
            <Branches
              targets={sources.map((s, i) => ({ y: (100 * (i + 0.5)) / sources.length, active: true }))}
              reverse
            />
            <Branches targets={records.map((r, i) => ({ y: (100 * (i + 0.5)) / records.length, active: true }))} />
          </div>
          <div className="column">
            <h3>
              原始字段库 <small>按出现次数</small>
            </h3>
            <div className="nodes">
              {records.map(([key, label, icon]) => (
                <button
                  className={'node ' + key}
                  key={key}
                  onClick={() =>
                    showReports({
                      key,
                      title: label + '分布',
                      reports: reports.filter((r) => r[key]?.length).sort((a, b) => b[key].length - a[key].length),
                    })
                  }
                >
                  <Icon name={icon} />
                  {label}
                  <b>{total(key)}</b>
                  <span className="chevron" />
                </button>
              ))}
            </div>
          </div>
          <div className="links">
            <Branches
              targets={links.map((items, i) => ({ y: (100 * (i + 0.5)) / brands.length, active: !!items.length }))}
            />
          </div>
          <div className="column">
            <h3>
              品牌字段映射 <small className="sample">本地示例</small>
            </h3>
            <div className="nodes">
              {brands.map((brand, i) => (
                <button
                  className={'node brand-node ' + (!links[i].length ? 'unused' : '')}
                  key={brand}
                  onClick={() => showBrand(brand, links[i][0]?.row)}
                >
                  <span>
                    <b>{brand}</b>
                    <small>{links[i].length ? '已映射 ' + links[i].length + ' 个字段' : '尚未映射'}</small>
                  </span>
                  <span className="chevron" />
                </button>
              ))}
            </div>
          </div>
        </div>
        <footer>
          <span>
            <i />
            已收录或引用
          </span>
          <span>
            <i className="dotted" />
            尚未引用
          </span>
          <small>品牌只引用有名称的模型字段，另有 {total('unnamed_configuration_entries')} 条未命名配置。</small>
        </footer>
      </section>
      <section className="references">
        <header>
          <h3>
            品牌引用明细 <small className="sample">本地示例</small>
          </h3>
          <small>
            {mappedFields} 条原始字段记录 · {references.length} 项品牌映射
          </small>
        </header>
        <table aria-label="品牌引用明细">
          <thead>
            <tr>
              <th>平台 / 报表</th>
              <th>原始字段</th>
              <th>品牌</th>
              <th>品牌字段名</th>
              <th>映射版本</th>
            </tr>
          </thead>
          <tbody>
            {references.map(({ brand, row, item }) => (
              <tr key={keyOf(brand, row)}>
                <td data-label="平台 / 报表">
                  {row.report.platformName} / {row.report.name}
                </td>
                <td data-label="原始字段">
                  <button className="field-name" onClick={() => showField(row)}>
                    {row.field.name} · {row.model.model_field_id}
                  </button>
                </td>
                <td data-label="品牌">{brand}</td>
                <td data-label="品牌字段名">
                  <button className="field-name" onClick={() => showBrand(brand, row, true)}>
                    {item.name}
                  </button>
                </td>
                <td data-label="映射版本">版本 {item.revision}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!references.length && <p className="dw-empty">还没有品牌引用原始字段。</p>}
      </section>
    </div>
  )
}

export function ReportList({ filter, choose, back }) {
  return (
    <>
      <div className="summary">
        <div className="titleline">
          <h2>{filter.title}</h2>
          <small>{filter.reports.length} 个入口</small>
        </div>
        <button className="link return" onClick={back}>
          返回字段清单
        </button>
        <p className="hint">已取配置仅指取得过一次完整配置。横线表示当前版本未收录。</p>
      </div>
      <div className="grid-scroll">
        <table aria-label="报表收录明细">
          <thead>
            <tr>
              <th>报表名称</th>
              <th>配置状态</th>
              <th>页面标签</th>
              <th>模型字段</th>
              <th>导出列</th>
              <th aria-label="打开" />
            </tr>
          </thead>
          <tbody>
            {filter.reports.map((report) => (
              <tr key={report.platformId + report.id} onClick={() => choose(report, filter.key)}>
                <td className="field-cell">
                  <button className="field-name">{report.name}</button>
                </td>
                <td>{states[report.configuration_status]}</td>
                {records.map(([key, title]) => (
                  <td key={key} data-label={title}>
                    {report[key]?.length || '—'}
                  </td>
                ))}
                <td className="end">
                  <span className="chevron" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
