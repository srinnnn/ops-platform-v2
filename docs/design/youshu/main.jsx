import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import Icon from '../../../frontend/frontend/src/ui/UiIcon.jsx'
import logo from '../../../frontend/frontend/src/assets/baozun-rsc.png'
import '../../../frontend/frontend/src/layout/digital-workspace.css'
import {
  catalogs,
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
import './dictionary.css'
import './coverage.css'

const navigation = [
  ['brands', '综合驾驶舱'],
  ['clock', '效率分析'],
  ['package', '品牌运营'],
  ['activity', '业务运行'],
  ['monitor', '系统监控'],
  ['shield', '安全与审计'],
  ['people', '员工管理'],
  ['help', '问题处理'],
]

function Shell({ children, home }) {
  return (
    <div className="digital-workspace digital-admin">
      <aside className="dw-sidebar">
        <div className="dw-brandmark">
          <img className="dw-logo" src={logo} alt="" />
          <span>
            <strong>管理中心</strong>
            <small>SUPER ADMIN CONSOLE</small>
          </span>
        </div>
        <div className="dw-nav-label">全平台管理</div>
        <div className="nav-context" aria-label="其他模块仅作展示">
          {navigation.map(([icon, label]) => (
            <span key={label} title={label}>
              <Icon name={icon} />
              <span className="dw-nav-copy">{label}</span>
            </span>
          ))}
        </div>
        <div className="dw-nav-label">管理入口</div>
        <nav className="dw-nav">
          <a
            href="#dictionary"
            aria-current="page"
            aria-label="数据字典"
            title="数据字典"
            onClick={(e) => {
              e.preventDefault()
              home()
            }}
          >
            <Icon name="data" />
            <span className="dw-nav-copy">数据字典</span>
          </a>
        </nav>
        <footer className="dw-side-footer">
          <div className="dw-avatar">演</div>
          <div className="dw-side-account">
            <strong>演示管理员</strong>
            <small>本地预览</small>
          </div>
        </footer>
      </aside>
      <main className="dw-main" id="dictionary">
        <header className="dw-topbar">
          <nav className="dw-crumb" aria-label="当前位置">
            运营中台<span>/</span>管理中心<span>/</span>
            <strong>数据字典</strong>
          </nav>
          <span className="demo">
            <Icon name="lock" />
            离线演示
          </span>
        </header>
        <div className="dw-content">{children}</div>
      </main>
    </div>
  )
}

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

function App() {
  const [overview, setOverview] = useState(true)
  const [mapping, setMapping] = useState(false)
  const [filter, setFilter] = useState(null)
  function showReports(next) {
    switchTab(false)
    setVersion(0)
    if (next.reports.length) choose(next.reports[0], next.key)
    setFilter(next)
  }
  function showBrand(name, source, edit) {
    switchTab(true)
    setBrand(name)
    choose(source?.report ?? catalogs[0].datasets.find((r) => r.id === initialReport))
    if (edit) open(source)
  }
  const [version, setVersion] = useState(0)
  const [platform, setPlatform] = useState(catalogs[0].platform_id)
  const [id, setId] = useState(initialReport)
  const [layer, setLayer] = useState('export')
  const [query, search] = useState('')
  const [row, open] = useState(null)
  const [brand, setBrand] = useState(brands[0])
  const [records, update] = useState(exampleRecords)
  const [notice, announce] = useState('')
  const versions = catalogs.filter((c) => c.platform_id === platform)
  const catalog = versions[mapping ? 0 : version] ?? versions[0]
  const reports = catalog.datasets
  const current = reports.find((r) => r.id === id) ?? reports[0]
  const q = query.trim().toLowerCase()
  const scope = q ? reports : [current]
  const lists = Object.fromEntries(Object.keys(layers).map((k) => [k, scope.flatMap((r) => rowsFor(r, k))]))
  const record = (r) => records[keyOf(brand, r)]?.at(-1)
  const active = lists[layer].length ? layer : lists.model.length ? 'model' : 'ui'
  const mode = mapping ? 'mapping' : q ? 'search' : active
  const source = mapping ? lists.model : q ? Object.values(lists).flat() : lists[active]
  const rows = source.filter((r) => !q || matches(r, q) || (mapping && record(r)?.name.toLowerCase().includes(q)))
  if (mapping)
    rows.sort((a, b) => Number(!!record(b)) - Number(!!record(a)) || Number(b.idx >= 0) - Number(a.idx >= 0))
  const paired = lists.export.length > 0 && lists.export.every((r) => r.model)
  const unknown = current.configuration_status === 'datasource_not_configured'
  function choose(r, key) {
    if (r.platformId !== platform) {
      setPlatform(r.platformId)
      setVersion(0)
    }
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
    setFilter(null)
    search('')
    announce('')
    window.scrollTo(0, 0)
  }
  function home() {
    switchTab(false)
    setOverview(true)
    setVersion(0)
    choose(catalogs[0].datasets.find((r) => r.id === initialReport))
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
    <Shell home={home}>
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
            {catalog.platform_name}
            {!mapping && (
              <select
                value={version}
                aria-label="资料版本"
                onChange={(e) => {
                  setVersion(+e.target.value)
                  setFilter(null)
                  search('')
                }}
              >
                {versions.map((c, i) => (
                  <option value={i} key={i}>
                    {versionName(c)}
                    {!i ? ' · 最新' : ''}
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
          copies={records}
          showReports={showReports}
          showBrand={showBrand}
          showField={(source) => {
            setPlatform(source.report.platformId)
            setVersion(0)
            open(source)
          }}
        />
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
                  catalog.coverage.datasource_unconfigured_reports +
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
            <section className="results">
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
                  ) : (
                    <div className="dw-empty">
                      {q
                        ? '没有匹配的字段，请更换关键词或清空搜索。'
                        : unknown
                          ? '这张报表还没设置数据来源，暂时无法核对字段。'
                          : '还没获取这张报表的字段清单，暂时无法设置品牌字段。'}
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        </>
      )}
      {row &&
        (mapping ? (
          <Mapping {...{ row, brand, records, save }} close={() => open(null)} />
        ) : (
          <FieldDetails {...{ row, catalog }} close={() => open(null)} />
        ))}
    </Shell>
  )
}

createRoot(document.getElementById('root')).render(<App />)
