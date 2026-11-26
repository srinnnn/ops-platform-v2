// Local plain-CSS adaptation of Tremor's Progress Bar composition.
// Source: https://www.tremor.so/docs/visualizations/progress-bar
import React from 'react';

export default function ProgressBar({ value, label, color }) {
  const known = value != null && Number.isFinite(value);
  const percent = known ? Math.min(100, Math.max(0, value)) : null;
  return <div className={`ui-progress-bar${known ? '' : ' is-unknown'}`} role="progressbar"
    aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}
    aria-valuetext={known ? undefined : '进度待填'} style={{ '--progress-color': color }}>
    <div style={{ width: known ? `${percent}%` : '0%' }} />
  </div>;
}
