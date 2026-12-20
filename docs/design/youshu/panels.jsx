import React, { useLayoutEffect, useRef, useState } from 'react'
import Icon from '../../../frontend/frontend/src/ui/UiIcon.jsx'
import { catalogs, layers, brands, column, keyOf, versionName } from './catalog'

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

function Facts({ items }) {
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

export function FieldDetails({ row, catalog, close }) {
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
  const sources = { export: '导出表头', model: '后台模型配置', ui: '页面记录' }
  return (
    <Panel title={field.name} label={layers[layer] + ' · 字段详情'} close={close}>
      <p className="path">
        {report.platformName} / {report.section} / {report.name}
      </p>
      <h3>字段位置</h3>
      <Facts
        items={{
          [layer === 'ui' ? '页面位置' : '所属组件']: group,
          ...(layer === 'export' || idx >= 0
            ? { 导出列: column(field.position) + ' 列 · 第 ' + (field.position + 1) + ' 列' }
            : {}),
          ...(model ? { 模型编号: model.model_field_id, 组件字段编号: model.widget_field_id } : {}),
          ...(layer === 'export' ? { 结构核对: model ? '列名与顺序一致' : '尚未找到整表对应关系' } : {}),
        }}
      />
      {model && ids.size > 1 && (
        <p className="caution">
          本报表有 {ids.size} 个模型编号使用「{field.name}」这一名称，请按所属组件区分。
        </p>
      )}
      <h3>统计口径</h3>
      {attrs.definition || attrs.unit || attrs.grain || attrs.refresh_frequency ? (
        <Facts
          items={{
            字段定义: attrs.definition,
            单位: attrs.unit,
            统计粒度: attrs.grain,
            更新频率: attrs.refresh_frequency,
          }}
        />
      ) : (
        <p className="muted">该字段的定义、单位、统计粒度和更新频率均待核实。</p>
      )}
      {notes.length > 0 && (
        <div className="reference">
          <strong>报表同名说明 · 仅供参考</strong>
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
          依据: sources[layer] + (layer === 'export' && model ? '、后台模型配置' : ''),
          核对日期: date,
          资料版本: catalog.catalog_version,
        }}
      />
      <details>
        <summary>查看各版本收录情况</summary>
        {catalogs
          .filter((c) => c.platform_id === report.platformId)
          .map((c) => {
            const item = c.datasets.find((d) => d.id === report.id)
            const match = item?.[layer + '_fields']?.find(
              (f) =>
                f.id === field.id &&
                f.name === field.name &&
                f.widget_field_id === field.widget_field_id &&
                f.model_field_id === field.model_field_id,
            )
            return (
              <p key={c.catalog_version}>
                {versionName(c)} {c === catalog ? '（当前查看）' : ''} ·{' '}
                {match ? '该位置已收录' : '未收录该位置的同一字段'}
              </p>
            )
          })}
      </details>
    </Panel>
  )
}

const labels = { name: '品牌字段名', definition: '字段定义', rule: '转换规则', scope: '统计口径' }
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

export function Mapping({ row, brand, records, close, save }) {
  const { report, model, group } = row
  const current = catalogs.find((c) => c.platform_id === report.platformId)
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
      version: current.catalog_version,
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
    <Panel label={brand + ' · ' + (copying ? '复制字段映射' : '品牌字段映射')} title={model.name} close={leave}>
      <p className="path">
        {report.platformName} / {report.name} / {group}
      </p>
      <Facts
        items={{
          模型编号: model.model_field_id,
          组件字段编号: model.widget_field_id,
          资料版本: current.catalog_version,
          当前映射: latest ? '版本 ' + latest.revision : '尚未映射',
        }}
      />
      {latest && <Origin item={latest} />}
      {copying ? (
        <>
          <h3>仅复制这一个字段</h3>
          <Facts items={{ 品牌字段名: latest.name, 来源品牌: brand, 目标品牌: target }} />
          {exists ? (
            <p role="alert" className="caution">
              目标品牌已有此字段映射，未覆盖。请切换到{target}查看。
            </p>
          ) : (
            <p className="reference">复制后两个品牌可以独立修改。后续变更不会同步。</p>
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
              {k === 'name' ? '（必填）' : ''}
              <input
                value={draft[k]}
                placeholder={k === 'rule' ? '仅记录文字，不执行公式' : '填写' + label}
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
              保存映射
            </button>
          </div>
          <small>仅在本页演示，刷新后恢复示例。</small>
          {history.length > 0 && (
            <details>
              <summary>
                <Icon name="history" /> 映射版本记录 · {history.length}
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
