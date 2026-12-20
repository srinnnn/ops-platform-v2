import React, { useCallback, useEffect, useState } from 'react'
import { ApiError, coreRequest } from '../api/core'
import DictionaryView from './dictionary/DictionaryView'
import './platform-dictionary.css'

type Attributes = {
  definition: string | null
  unit: string | null
  grain: string | null
  refresh_frequency: string | null
}
type Source = {
  id: string
  kind: string
  evidence_file: string
  evidence_sha256: string
  origin: string | null
  path: string | null
  article_id: number | null
  checked_at: string
}
type Reference = { reference_id: string; relation: string }
type Definition = {
  id: string
  label: string
  source_id: string
  document_path: string[]
  attributes: Attributes
  conflict_group: string | null
  warnings: string[]
  location: { html_line: number; global_paragraph_ordinal: number }
}
type Field = {
  id: string
  name: string
  source_id: string
  source_pointer: string
  semantic_status: string
  attributes: Attributes
  references: Reference[]
}
type UIField = Field & {
  role: string
  group_label: string | null
  position: number
  parent_candidates: { widget_id: number; title: string }[]
}
type ModelField = Field & {
  position: number
  widget_id: number
  model_field_id: number | null
  widget_field_id: number | null
  raw_field_type_code: number | null
  raw_table_field_type_code: number | null
  physical_column_name: string | null
  physical_type: string | null
  api_key: string | null
}
type ReportNote = {
  id: string
  widget_id: number
  content: string
  source_id: string
  source_pointer: string
  warnings: string[]
}
type Dataset = {
  id: string
  name: string
  section: string
  navigation_group: string
  evidence_status: string
  configuration_status: string
  gaps: string[]
  ui_fields: UIField[]
  export_fields?: UIField[]
  report_notes?: ReportNote[]
  model_fields: ModelField[]
  unnamed_configuration_entries: ModelField[]
  widgets: { id: number; title: string; parent_id: number | null }[]
}
type Convention = {
  id: string
  name: string
  source_id: string
  source_pointer: string
  order_basis: string
  amount_basis: string
  applicability: string
}
type Catalog = {
  platform_id: string
  platform_name: string
  schema_version: number
  catalog_version: string
  catalog_sha256: string
  versions: string[]
  sources: Source[]
  definitions: Definition[]
  datasets: Dataset[]
  conventions: Convention[]
  coverage: {
    candidates: number
    ui_occurrences: number
    named_configuration_occurrences: number
    unnamed_configuration_occurrences: number
    complete_configuration_reports: number
    export_column_occurrences?: number
  }
}

const platform = 'tencent-youshu'

async function fetchCatalog(version: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ platform, ...(version ? { version } : {}) })
  const value = await coreRequest<Catalog>('/admin/platform-dictionary?' + params, { signal })
  if (
    value.schema_version !== 2 ||
    value.platform_id !== platform ||
    !value.catalog_version ||
    (version && value.catalog_version !== version) ||
    !value.versions?.includes(value.catalog_version) ||
    !Array.isArray(value.datasets) ||
    !value.coverage
  )
    throw new Error('字典资料与所选版本不符。')
  return {
    ...value,
    datasets: value.datasets.map((r) => ({
      ...r,
      platformId: value.platform_id,
      platformName: value.platform_name,
    })),
  }
}

type Snapshot = Awaited<ReturnType<typeof fetchCatalog>>
export default function PlatformDictionary() {
  const [latest, setLatest] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const loadVersion = useCallback(async (version: string, signal?: AbortSignal) => {
    try {
      return await fetchCatalog(version, signal)
    } catch (reason) {
      if (!signal?.aborted && reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) {
        setLatest(null)
        setError('没有查看平台数据字典的权限。')
      }
      throw reason
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    loadVersion('', controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setLatest(value)
      })
      .catch(() => {
        if (!controller.signal.aborted) setError((message) => message || '平台数据字典暂不可用，请重新读取。')
      })
    return () => controller.abort()
  }, [loadVersion, attempt])
  if (latest?.datasets.length) return <DictionaryView latest={latest} loadVersion={loadVersion} />
  return (
    <section className="platform-dictionary" aria-label="平台数据字典">
      <div className="dw-page-head">
        <h1>数据字典</h1>
      </div>
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button className="dw-button" onClick={() => setAttempt((n) => n + 1)}>
            重新读取
          </button>
        </div>
      ) : (
        <p role="status">{latest ? '当前版本暂未收录报表。' : '正在读取平台数据字典…'}</p>
      )}
    </section>
  )
}
