import React from 'react';

export default function WorkspaceHeading({ eyebrow, title, description, aside, className = '', ariaLabel }) {
  return <div className={`workspace-heading ${className}`}>
    <div className="workspace-heading-copy">{eyebrow && <span className="workspace-eyebrow">{eyebrow}</span>}<h2 aria-label={ariaLabel}>{title}</h2><p>{description}</p></div>
    {aside && <div className="workspace-heading-aside">{aside}</div>}
  </div>;
}
