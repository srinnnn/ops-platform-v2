import React from 'react';

type Metric = readonly [label: string, value: number | null, context: string];
type Note = readonly [label: string, description: string];

export function AdminAreaNotes({title, source, notes}: {title: string; source: string; notes: readonly Note[]}) {
  return <section className="area-demo-panel">
    <header className="area-demo-block-heading"><h2>{title}</h2><span>{source}</span></header>
    <ul className="area-demo-notes">{notes.map(([label, description]) => <li key={label}>
      <div><strong>{label}</strong><small>{description}</small></div>
    </li>)}</ul>
  </section>;
}

export default function AdminAreaOverview({title, source, metrics, notesTitle, notesSource, notes}: {
  title: string; source: string; metrics: readonly Metric[]; notesTitle: string; notesSource: string; notes: readonly Note[];
}) {
  return <div className="area-demo-summary">
    <section className="area-demo-panel" aria-label={title}>
      <header className="area-demo-block-heading"><h2>{title}</h2><span>{source}</span></header>
      <dl className="area-demo-metrics">{metrics.map(([label, value, context]) => <div key={label}>
        <dt>{label}</dt><dd><strong>{value === null ? '—' : value.toLocaleString('zh-CN')}</strong><small>{context}</small></dd>
      </div>)}</dl>
    </section>
    <AdminAreaNotes title={notesTitle} source={notesSource} notes={notes}/>
  </div>;
}
