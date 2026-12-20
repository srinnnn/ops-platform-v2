import React, { useEffect, useRef, useState } from 'react'
import Icon from '../../ui/UiIcon.jsx'
import { CatalogEvidence, ReportEvidence } from './Evidence'
import {
  layers,
  brands,
  column,
  versionName,
  initialReport,
  rowsFor,
  matches,
  keyOf,
  exampleRecords,
} from './catalog'
import { FieldDetails, Mapping } from './panels'
import { Overview, ReportList } from './Coverage'
function Directory({ reports, current, choose, browsing }) {
  const groups = [...new Set(reports.map((r) => r.section))]
  const [expanded, expand] = useState(current.section)
  const currentButton = useRef(null)
  useEffect(() => {
    const node = currentButton.current
    if (!node) return
    const groupList = node.parentElement
    const bottom = node.offsetTop + node.offsetHeight
    groupList.scrollTop = Math.max(0, bottom - groupList.clientHeight + 6)
  }, [expanded, current.id])
  return (
    <>
      <aside className="directory">
        <h3>
          报表目录 <small>{reports.length} 张报表</small>
        </h3>
        <div className="groups">
          {groups.map((group) => {
            const entries = reports.filter((r) => r.section === group)
            const open = expanded === group
            return (
              <React.Fragment key={group}>
                <button className="group" aria-expanded={open} onClick={() => expand(open ? '' : group)}>
                  <span className="chevron" />
                  {group}
                  <small>{entries.length}</small>
                </button>
                {open &&
                  entries.map((r) => (
                    <button
                      className="report"
                      key={r.id}
                      ref={r === current ? currentButton : null}
                      aria-current={!browsing && r === current ? 'true' : undefined}
                      onClick={() => choose(r)}
                    >
                      {r.name}
                    </button>
                  ))}
              </React.Fragment>
            )
          })}
        </div>
      </aside>
      <select
        className="mobile-directory"
        aria-label="报表目录"
        value={browsing ? '' : current.id}
        onChange={(e) => choose(reports.find((r) => r.id === e.target.value))}
      >
        {browsing && (
          <option disabled value="">
            选择报表
          </option>
        )}
        {groups.map((g) => (
          <optgroup key={g} label={g}>
            {reports
              .filter((r) => r.section === g)
              .map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </>
  )
}

function Table({ rows, mode, open, record, searching }) {
  const mapping = mode === 'mapping'
  const compare = mode === 'export'
  const labels = mapping
    ? ['平台字段名', '报表中的位置', '品牌字段名', '设置版本']
    : compare
      ? ['列号', '导出列名', '平台字段名', '字段编号', '列名和顺序']
      : ['字段名称', searching ? '报表 · 位置' : '所在位置', '字段编号', '来源']
  return (
    <div className="grid-scroll" key={mode}>
      <table aria-label={mapping ? '品牌字段设置' : compare ? layers.export : '字段清单'}>
        <thead>
          <tr>
            {labels.map((t) => (
              <th key={t}>{t}</th>
            ))}
            <th aria-label="查看" />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const { report, field, model, group, layer } = row
            const saved = mapping && record(row)
            const name = (
              <button
                className="field-name"
                onClick={(e) => {
                  e.stopPropagation()
                  e.currentTarget.focus()
                  open(row)
                }}
              >
                {field.name}
              </button>
            )
            return (
              <tr
                key={report.id + layer + field.id}
                onClick={(e) => {
                  e.currentTarget.querySelector('button').focus()
                  open(row)
                }}
              >
                {compare && (
                  <td className="pos">
                    <span>{column(field.position)}</span>
                  </td>
                )}
                <td className="field-cell">{name}</td>
                {compare ? (
                  <>
                    <td data-label="平台字段名">{model?.name ?? '待核实'}</td>
                    <td className="num" data-label="字段编号">
                      {model?.model_field_id ?? '待核实'}
                    </td>
                    <td>
                      <span className={model ? 'ok' : 'muted'}>
                        {model && <Icon name="check" />}
                        {model ? '一致' : '待核实'}
                      </span>
                    </td>
                  </>
                ) : (
                  <>
                    <td data-label="位置" className="position">
                      {searching && report.name + ' · '}
                      {group}
                    </td>
                    {mapping ? (
                      <>
                        <td data-label="品牌字段名">
                          {saved?.name ?? <span className="link">设置品牌字段</span>}
                        </td>
                        <td>{saved ? '版本 ' + saved.revision : <span className="muted">—</span>}</td>
                      </>
                    ) : (
                      <>
                        <td data-label="字段编号" className="num">
                          {model?.model_field_id ?? '—'}
                        </td>
                        <td>
                          <small>{layers[layer]}</small>
                        </td>
                      </>
                    )}
                  </>
                )}
                <td className="end">
                  <span className="chevron" />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export default function DictionaryView({ latest, loadVersion }) {
  const versions = latest.versions
  const defaultReport = latest.datasets.find((r) => r.id === initialReport) ?? latest.datasets[0]
  const [version, setVersion] = useState(latest.catalog_version)
  const [revision, setRevision] = useState(null)
  const [retry, setRetry] = useState(0)
  const [loadError, setLoadError] = useState('')
  const catalog = version === latest.catalog_version ? latest : revision
  useEffect(() => {
    if (version === latest.catalog_version) return
    const controller = new AbortController()
    loadVersion(version, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setRevision(value)
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError('没有读到这个版本的资料，请重新读取。')
      })
    return () => controller.abort()
  }, [version, retry, latest, loadVersion])
  function selectVersion(next) {
    setVersion(next)
    setRevision(null)
    setLoadError('')
    setFilter(null)
    search('')
    open(null)
    announce('')
    setLayer('export')
  }
  const [overview, setOverview] = useState(true)
  const [mapping, setMapping] = useState(false)
  const [filter, setFilter] = useState(null)
  function showReports(next) {
    switchTab(false)
    if (next.reports.length) choose(next.reports[0], next.key)
    setFilter(next)
  }
  function showBrand(name, source, edit) {
    switchTab(true)
    setBrand(name)
    choose(source?.report ?? defaultReport)
    if (edit) open(source)
  }
  const [id, setId] = useState(defaultReport.id)
  const [layer, setLayer] = useState('export')
  const [query, search] = useState('')
  const [row, open] = useState(null)
  const [brand, setBrand] = useState(brands[0])
  const [records, update] = useState(() => exampleRecords(latest))
  const [notice, announce] = useState('')
  const reports = catalog?.datasets ?? []
  const current = reports.find((r) => r.id === id) ?? reports[0]
  const q = query.trim().toLowerCase()
  const scope = q ? reports : current ? [current] : []
  const lists = Object.fromEntries(Object.keys(layers).map((k) => [k, scope.flatMap((r) => rowsFor(r, k))]))
  const record = (r) => records[keyOf(brand, r)]?.at(-1)
  const active = lists[layer].length ? layer : lists.model.length ? 'model' : lists.export.length ? 'export' : 'ui'
  const mode = mapping ? 'mapping' : q ? 'search' : active
  const source = mapping ? lists.model : q ? Object.values(lists).flat() : lists[active]
  const rows = source.filter((r) => !q || matches(r, q) || (mapping && record(r)?.name.toLowerCase().includes(q)))
  if (mapping)
    rows.sort((a, b) => Number(!!record(b)) - Number(!!record(a)) || Number(b.idx >= 0) - Number(a.idx >= 0))
  const paired = lists.export.length > 0 && lists.export.every((r) => r.model)
  const noteReports =
    !mapping && q ? reports.filter((r) => r.report_notes?.some((n) => n.content.toLowerCase().includes(q))) : []
  const unknown = current?.configuration_status === 'datasource_not_configured'
  function choose(r, key) {
    setId(r.id)
    search('')
    announce('')
    setFilter(null)
    const preferred = Object.keys(layers).find((k) => k + '_fields' === key)
    setLayer(preferred ?? (r.export_fields?.length ? 'export' : r.model_fields.length ? 'model' : 'ui'))
  }
  function switchTab(next) {
    setOverview(false)
    setMapping(next)
    if (next) selectVersion(latest.catalog_version)
    setFilter(null)
    search('')
    announce('')
    window.scrollTo(0, 0)
  }
  function home() {
    switchTab(false)
    setOverview(true)
    selectVersion(latest.catalog_version)
    choose(defaultReport)
  }
  function save(target, item) {
    const key = keyOf(target, row)
    if (target !== brand && records[key]?.length) return
    update({ ...records, [key]: [...(records[key] ?? []), item] })
    setId(row.report.id)
    setBrand(target)
    search('')
    open(null)
    window.scrollTo(0, 0)
    announce(
      target === brand
        ? '本页已保存「' + item.name + '」版本 ' + item.revision
        : '已复制到' + target + '，两边可以独立修改。',
    )
  }
  return (
    <section className="platform-dictionary" aria-label="平台数据字典">
      <div className="dw-page-head">
        <div>
          <div className="dw-eyebrow">FIELD DICTIONARY</div>
          <h1>数据字典</h1>
        </div>
        {overview ? (
          <span className="overview-scope">
            <Icon name="layers" />
            全部平台
          </span>
        ) : (
          <div className="product">
            <Icon name="data" />
            {latest.platform_name}
            {!mapping && (
              <select value={version} aria-label="资料版本" onChange={(e) => selectVersion(e.target.value)}>
                {versions.map((c) => (
                  <option value={c} key={c}>
                    {versionName(c)}
                    {c === latest.catalog_version ? ' · 最新' : ''}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>
      <div className="tabs" aria-label="数据字典工作区">
        <button aria-pressed={overview} onClick={home}>
          收录总览
        </button>
        <button aria-pressed={!overview && !mapping} onClick={() => switchTab(false)}>
          平台字段库
        </button>
        <button aria-pressed={mapping} onClick={() => switchTab(true)}>
          品牌字段设置
        </button>
      </div>
      {overview ? (
        <Overview
          catalogs={[latest]}
          copies={records}
          showReports={showReports}
          showBrand={showBrand}
          showField={open}
        />
      ) : loadError ? (
        <div role="alert">
          <p>{loadError}</p>
          <button
            className="dw-button"
            onClick={() => {
              setLoadError('')
              setRetry((n) => n + 1)
            }}
          >
            重新读取
          </button>
        </div>
      ) : !catalog ? (
        <p role="status">正在读取所选版本…</p>
      ) : !current ? (
        <p role="status">这个版本未收录报表。</p>
      ) : (
        <>
          <div className="toolbar">
            {mapping && (
              <select
                className="brand"
                aria-label="当前品牌"
                value={brand}
                onChange={(e) => {
                  setBrand(e.target.value)
                  announce('')
                  search('')
                }}
              >
                {brands.map((b) => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            )}
            <label className="search">
              <Icon name="search" />
              <input
                type="search"
                aria-label="搜索全部报表"
                placeholder="搜索报表名、字段名或字段编号"
                value={query}
                onChange={(e) => {
                  search(e.target.value)
                  setFilter(null)
                  announce('')
                }}
              />
            </label>
            <div className="context">
              {mapping
                ? '仅在本页演示，刷新后恢复示例'
                : '已获取 ' +
                  catalog.coverage.complete_configuration_reports +
                  ' 张报表的字段清单 · ' +
                  reports.filter((r) => r.configuration_status === 'unverified').length +
                  ' 张待核实 · ' +
                  reports.filter((r) => r.configuration_status === 'datasource_not_configured').length +
                  ' 张未设置数据来源'}
            </div>
          </div>
          <div className="workarea">
            <Directory
              key={q ? 'search' : current.id}
              reports={reports}
              current={current}
              choose={choose}
              browsing={!!filter || !!q}
            />
            <section
              className="results"
              aria-label={q ? '全部报表的搜索结果' : current.section + ' / ' + current.name}
            >
              {filter ? (
                <ReportList filter={filter} choose={choose} back={() => setFilter(null)} />
              ) : (
                <>
                  <div className="summary">
                    <div className="titleline">
                      <h2>{q ? '全部报表的搜索结果' : current.name}</h2>
                      <small>
                        {q
                          ? rows.length + ' 条记录'
                          : mapping
                            ? rows.filter(record).length + ' 个字段已设置'
                            : current.section}
                      </small>
                    </div>
                    {q ? (
                      <button className="link return" onClick={() => search('')}>
                        返回{current.name}
                      </button>
                    ) : !mapping ? (
                      <div className="layers">
                        {Object.entries(layers).map(
                          ([k, label]) =>
                            !!lists[k].length && (
                              <button key={k} aria-pressed={active === k} onClick={() => setLayer(k)}>
                                {label} <span>{lists[k].length}</span>
                              </button>
                            ),
                        )}
                      </div>
                    ) : null}
                    {!q && !mapping && active === 'export' && (
                      <div className="hint">
                        <Icon name="layers" />
                        <span>{current.export_fields[0].group_label}</span>
                        <small>
                          {paired
                            ? '只核对列名和顺序，点击字段名查看统计说明'
                            : '目前只有导出列名，对应的平台字段还需核实'}
                        </small>
                      </div>
                    )}
                    {!q && !mapping && active === 'model' && (
                      <p className="hint">
                        同名字段可能含义不同，请查看它在报表中的位置。
                        {current.unnamed_configuration_entries.length > 0 &&
                          '另有 ' + current.unnamed_configuration_entries.length + ' 个字段没有名称，未列出。'}
                      </p>
                    )}
                    {!q && !mapping && active === 'ui' && (
                      <p className="hint">
                        {unknown ? '这张报表还没设置数据来源。' : !lists.model.length ? '数据字段还需核实。' : ''}
                        这里只展示页面上的文字。名称相同的字段可能含义不同。
                      </p>
                    )}
                    {mapping && (
                      <p role="status" className={notice ? 'hint ok' : 'hint'}>
                        {notice || '点击字段名，设置品牌使用的名称和统计说明。计算方法只作记录。'}
                      </p>
                    )}
                  </div>
                  {rows.length ? (
                    <Table
                      key={mode + current.id + brand + version + q}
                      rows={rows}
                      mode={mode}
                      record={record}
                      searching={!!q}
                      open={open}
                    />
                  ) : noteReports.length ? null : (
                    <div className="dw-empty" role="status">
                      {q
                        ? '没有匹配的字段，请更换关键词或清空搜索。'
                        : unknown
                          ? '这张报表还没设置数据来源，暂时无法核对字段。'
                          : mapping
                            ? '还没获取这张报表的字段清单，暂时无法设置品牌字段。'
                            : '还没获取这张报表的字段清单，请查看待核实范围。'}
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
          {!mapping && !filter && (
            <>
              {q ? (
                noteReports.map((report) => <ReportEvidence key={report.id} {...{ catalog, report, query: q }} />)
              ) : (
                <ReportEvidence {...{ catalog, report: current, query: '' }} />
              )}
              <CatalogEvidence catalog={catalog} />
            </>
          )}
        </>
      )}
      {row &&
        (mapping ? (
          <Mapping {...{ row, brand, records, save, catalog: latest }} close={() => open(null)} />
        ) : (
          <FieldDetails {...{ row, catalog, versions, loadVersion }} close={() => open(null)} />
        ))}
    </section>
  )
}
