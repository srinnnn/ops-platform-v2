// Lightweight adaptation of React Bits Spotlight Card, without ambient animation.
import React from 'react';
import './shared-ui.css';

export default function SpotlightSurface({ as: Tag = 'div', className = '', children, ...props }) {
  const move = event => {
    if (event.pointerType === 'touch') return;
    const element = event.currentTarget;
    const bounds = element.getBoundingClientRect();
    element.style.setProperty('--spotlight-x', `${event.clientX - bounds.left}px`);
    element.style.setProperty('--spotlight-y', `${event.clientY - bounds.top}px`);
  };
  return <Tag {...props} className={`portal-spotlight ${className}`} onPointerMove={move}>{children}</Tag>;
}
