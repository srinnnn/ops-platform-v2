import React from 'react';
import './BrandLogo.css';

export function hasBrandArtwork(_code, name) {
  return typeof name === 'string' && name.trim().length > 0;
}

export default function BrandLogo({code, name, label, layout}) {
  // Only the display name can supply text. Codes may be opaque identifiers.
  const title = hasBrandArtwork(code, name) ? name.trim() : '';
  if (layout === 'wall' || layout === 'orbit') {
    return <span className="brand-name-mark">{title}</span>;
  }
  const words = title.split(/\s+/);
  const mark = words.length > 1
    ? words.slice(0, 2).map(word => Array.from(word)[0]).join('')
    : Array.from(title).slice(0, 2).join('');
  return <span className="brand-logo-set" role={label ? 'img' : undefined} aria-label={label}
    aria-hidden={label ? undefined : true}>
    <span className="brand-logo-monogram">{mark || '·'}</span>
  </span>;
}
