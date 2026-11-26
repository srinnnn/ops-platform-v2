// Bento card composition adapted to real operational metrics.
import React from 'react';
import SpotlightSurface from './SpotlightSurface.jsx';
import UiIcon from './UiIcon.jsx';

export default function MetricCard({ label, value, unit, description, icon, featured = false }) {
  return <SpotlightSurface as="article" className={`metric-card${featured ? ' is-featured' : ''}`}>
    <span>{label}</span><div className="metric-symbol"><UiIcon name={icon} /></div>
    <strong>{value}<small> {unit}</small></strong><p>{description}</p>
  </SpotlightSurface>;
}
