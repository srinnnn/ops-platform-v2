import React from 'react';
import UiIcon from './UiIcon.jsx';

export default function ServicePreview({ type }) {
  return <div className={`service-preview service-preview--${type}`} aria-hidden="true">
    {type === 'data' ? <div className="preview-data-sheet"><div className="preview-data-title"><UiIcon name="data" /><i /></div>{[0, 1, 2].map(row => <div className="preview-data-row" key={row}><i /><i /><i /></div>)}</div>
      : <div className="preview-image-stack">{[0, 1, 2].map(index => <div key={index}><UiIcon name="image" /></div>)}</div>}
  </div>;
}
