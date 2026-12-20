import React, { useLayoutEffect, useRef, useState } from 'react'
import Icon from '../../ui/UiIcon.jsx'
import { Facts, FieldEvidence } from './Evidence'
import { layers, brands, column, keyOf, versionName } from './catalog'

function Panel({ title, label, close, children }) {
  const ref = useRef()
  useLayoutEffect(() => {
    const dialog = ref.current
    const trigger = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby="panel-title"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <div className="panel-top">
        <div>
          <small>{label}</small>
          <h2 id="panel-title">{title}</h2>
        </div>
        <button className="close" onClick={close} aria-label="关闭详情">
          ×
        </button>
      </div>
      <div className="panel-body" key={label}>
        {children}
      </div>
    </dialog>
  )
}

function VersionHistory({ row, catalog, versions, loadVersion }) {
  const { report, layer, field } = row
  const [results, setResults] = useState({})
  const controller = useRef(null)
  useLayoutEffect(() => {
    const active = new AbortController()
    controller.current = active
    return () => active.abort()
  }, [])
  const update = (version, result) => setResults((prev) => ({ ...prev, [version]: result }))

  async function check(version) {
    const { signal } = controller.current
    update(version, 'loading')
    try {
      const snapshot = await loadVersion(version, signal)
      if (signal.aborted) return
      if (snapshot.platform_id !== catalog.platform_id || snapshot.catalog_version !== version) {
        update(version, 'error')
        return
      }
      const item = snapshot.datasets.find((d) => d.id === report.id)
      const match = item?.[layer + '_fields']?.some(
        (f) =>
          f.id === field.id &&
          f.name === field.name &&
          f.widget_id === field.widget_id &&
          f.widget_field_id === field.widget_field_id &&
          f.model_field_id === field.model_field_id &&
          f.position === field.position,
      )
      update(version, match ? 'present' : 'absent')
    } catch (error) {
      if (signal.aborted) return
      update(version, error?.status === 401 || error?.status === 403 ? 'denied' : 'error')
    }
  }
  function expand(event) {
    if (!event.currentTarget.open) return
    for (const version of versions) {
      if (version !== catalog.catalog_version && !results[version]) check(version)
    }
  }
  return (
    <details onToggle={expand}>
      <summary>查看各版本收录情况</summary>
      {versions.map((version) => {
        const current = version === catalog.catalog_version
        const name = versionName(version)
        const result = current ? 'present' : results[version]
        return (
          <p key={version}>
            {name} {current ? '（当前查看）' : ''} ·{' '}
            {result === 'present' && '该位置已收录'}
            {result === 'absent' && '这个位置没有收录该字段'}
            {result === 'loading' && <span role="status">正在核对…</span>}
            {result === 'denied' && <span role="alert">没有查看这个版本的权限。</span>}
            {result === 'error' && (
              <>
                <span role="alert">未能读取这个版本，请重试。</span>
                <button className="link" onClick={() => check(version)}>重新读取{name}</button>
              </>
            )}
          </p>
        )
      })}
    </details>
  )
}

export function FieldDetails({ row, catalog, close, versions, loadVersion }) {
  const { report, field, group, model, layer, idx } = row
  const attrs = field.attributes
  const ids = new Set(
    report.model_fields
      .filter((f) => f.name === field.name && f.model_field_id != null)
      .map((f) => f.model_field_id),
  )
  const notes = [
    ...new Set(
      (report.report_notes ?? [])
        .flatMap((n) => n.content.split(/\r?\n/))
        .filter((line) => line.startsWith(field.name + '：')),
    ),
  ]
  const conflicts = [
    ...new Set(
      (report.report_notes ?? [])
        .flatMap((n) => n.content.split(/\r?\n/))
        .filter((line) => line.startsWith('下单支付转化率：')),
    ),
  ]
  const date = catalog.sources.find((s) => s.id === field.source_id)?.checked_at
  const sources = { export: '导出表格', model: '平台字段清单', ui: '报表页面' }
  return (
    <Panel title={field.name} label={layers[layer] + ' · 字段详情'} close={close}>
      <p className="path">
        {report.platformName} / {report.section} / {report.name}
      </p>
      <h3>字段位置</h3>
      <Facts
        items={{
          [layer === 'ui' ? '页面位置' : '报表中的位置']: group,
          ...(layer === 'export' || idx >= 0
            ? { 导出表格位置: column(field.position) + ' 列 · 第 ' + (field.position + 1) + ' 列' }
            : {}),
          ...(layer === 'export' ? { 表头核对: model ? '列名和顺序一致' : '还没核实整张表的列名和顺序' } : {}),
        }}
      />
      {model && ids.size > 1 && (
        <p className="caution">
          这张报表里有 {ids.size} 个字段都叫「{field.name}」，请先确认它在哪张图或表里。
        </p>
      )}
      <h3>统计说明</h3>
      {attrs.definition || attrs.unit || attrs.grain || attrs.refresh_frequency ? (
        <Facts
          items={{
            字段含义: attrs.definition,
            单位: attrs.unit,
            按什么统计: attrs.grain,
            更新频率: attrs.refresh_frequency,
          }}
        />
      ) : (
        <p className="muted">这个字段的含义、单位、统计方式和更新频率还需核实。</p>
      )}
      {notes.length > 0 && (
        <div className="reference">
          <strong>报表中同名字段的说明，仅供参考</strong>
          {notes.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
      {idx >= 0 && field.name === 'UV' && (
        <p className="caution">同一访客可能出现在多个渠道。各渠道 UV 相加不能作为全店访客数。</p>
      )}
      {conflicts.length > 1 && (
        <details>
          <summary>报表中「下单支付转化率」有两种说明</summary>
          {conflicts.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <p>两种表达不一致，均未用于计算。</p>
        </details>
      )}
      <h3>资料来源</h3>
      <Facts
        items={{
          依据: sources[layer] + (layer === 'export' && model ? '、平台字段清单' : ''),
          核对日期: date,
          资料版本: versionName(catalog),
          ...(model
            ? {
                平台字段编号: model.model_field_id,
                图表编号: model.widget_id,
                图表内字段编号: model.widget_field_id,
              }
            : {}),
        }}
      />
      <FieldEvidence row={row} catalog={catalog} />
      <VersionHistory
        key={JSON.stringify([catalog.catalog_version, report.id, layer, field.id])}
        {...{ row, catalog, versions, loadVersion }}
      />
    </Panel>
  )
}

const labels = { name: '品牌字段名', definition: '字段含义', rule: '计算方法', scope: '统计范围' }
const blank = { name: '', definition: '', rule: '', scope: '' }
const values = (item) => Object.fromEntries(Object.keys(labels).map((k) => [k, item[k]]))
function Origin({ item }) {
  return item.from ? (
    <p className="reference">
      复制自{item.from.brand} · 版本 {item.from.revision}
      <br />
      {item.from.time}（北京时间）
    </p>
  ) : null
}

export function Mapping({ row, brand, records, close, save, catalog }) {
  const { report, model, group } = row
  const history = records[keyOf(brand, row)] ?? []
  const latest = history.at(-1)
  const [draft, setDraft] = useState(values(latest ?? blank))
  const [copying, copy] = useState(false)
  const [discard, confirmDiscard] = useState(false)
  const target = brands.find((b) => b !== brand)
  const exists = records[keyOf(target, row)]?.length > 0
  const changed = Object.keys(labels).some((k) => draft[k] !== (latest ?? blank)[k])
  function leave() {
    if (copying) copy(false)
    else if (changed && !discard) confirmDiscard(true)
    else if (discard) confirmDiscard(false)
    else close()
  }
  function submit(e) {
    e.preventDefault()
    if (!changed || !draft.name.trim()) return
    save(brand, {
      ...draft,
      name: draft.name.trim(),
      revision: history.length + 1,
      version: catalog.catalog_version,
      from: latest?.from,
    })
  }
  function duplicate() {
    if (!latest || changed || exists) return
    const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    save(target, {
      ...values(latest),
      revision: 1,
      version: latest.version,
      from: { brand, revision: latest.revision, time },
    })
  }
  return (
    <Panel label={brand + ' · ' + (copying ? '复制字段设置' : '品牌字段设置')} title={model.name} close={leave}>
      <p className="path">
        {report.platformName} / {report.name} / {group}
      </p>
      <Facts
        items={{
          平台字段编号: model.model_field_id,
          资料版本: versionName(catalog),
          当前设置: latest ? '版本 ' + latest.revision : '尚未设置',
        }}
      />
      {latest && <Origin item={latest} />}
      {copying ? (
        <>
          <h3>只复制这个字段的设置</h3>
          <Facts items={{ 品牌字段名: latest.name, 复制自: brand, 复制到: target }} />
          {exists ? (
            <p role="alert" className="caution">
              {target}已经设置过这个字段，原有设置已保留。请切换到{target}查看。
            </p>
          ) : (
            <p className="reference">复制后，修改一个品牌的设置不会影响另一个品牌。</p>
          )}
          <div className="actions">
            <button className="dw-button" onClick={() => copy(false)}>
              取消
            </button>
            {!exists && (
              <button className="primary" onClick={duplicate}>
                确认复制
              </button>
            )}
          </div>
        </>
      ) : discard ? (
        <div className="caution">
          <strong>有尚未保存的修改，确定放弃吗？</strong>
          <div className="actions">
            <button className="dw-button" onClick={() => confirmDiscard(false)}>
              继续编辑
            </button>
            <button className="dw-button" onClick={close}>
              放弃修改
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit}>
          {Object.entries(labels).map(([k, label]) => (
            <label key={k}>
              {label}
              {k === 'name' ? '（必填）' : k === 'rule' ? '（仅作说明）' : ''}
              <input
                value={draft[k]}
                placeholder={k === 'rule' ? '只记录方法，不会自动计算' : '填写' + label}
                required={k === 'name'}
                onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
              />
            </label>
          ))}
          <div className="actions">
            {latest && (
              <button className="dw-button" type="button" disabled={changed} onClick={() => copy(true)}>
                复制到其他品牌
              </button>
            )}
            <button className="primary" type="submit" disabled={!draft.name.trim() || !changed}>
              保存设置
            </button>
          </div>
          <small>仅在本页演示，刷新后恢复示例。</small>
          {history.length > 0 && (
            <details>
              <summary>
                <Icon name="history" /> 修改记录 · {history.length}
              </summary>
              {[...history].reverse().map((item) => (
                <div key={item.revision}>
                  <h3>版本 {item.revision}</h3>
                  <Facts
                    items={Object.fromEntries(Object.entries(labels).map(([k, v]) => [v, item[k] || '未填写']))}
                  />
                  <Origin item={item} />
                </div>
              ))}
            </details>
          )}
        </form>
      )}
    </Panel>
  )
}
