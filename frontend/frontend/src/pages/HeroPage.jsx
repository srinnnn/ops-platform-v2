import React, { useEffect, useRef, useState } from 'react';
import mountGalaxy from './galaxy.js';
import { galaxyArtwork } from '../ui/galaxyArtwork.js';
import BrandLogo from '../ui/BrandLogo.jsx';

/** @param {{onEnter: () => void, actionLabel?: string, actionDisabled?: boolean, description?: string, animateEntry?: boolean, children?: import('react').ReactNode}} props */
export default function HeroPage({ onEnter, actionLabel = '进入工作台', actionDisabled = false, description = '查报表、找素材、做配置，从你的品牌开始。', animateEntry = true, children }) {
  const canvas = useRef(null);
  const control = useRef(null);
  const orbit = useRef(null);
  const scene = useRef(null);
  const timer = useRef(null);
  const [ready, setReady] = useState(false);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const galaxy = mountGalaxy({ canvas: canvas.current, control: control.current, orbit: orbit.current });
    scene.current = galaxy;
    setReady(Boolean(galaxy));
    return () => {
      galaxy?.dispose();
      clearTimeout(timer.current);
    };
  }, []);

  function enter() {
    if (actionDisabled) return;
    if (!animateEntry) { onEnter(); return; }
    if (timer.current !== null) return;
    if (!scene.current || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      onEnter();
      return;
    }
    setLeaving(true);
    scene.current.depart();
    timer.current = setTimeout(onEnter, 510);
  }

  return <section className="space-hero" data-leaving={leaving} aria-labelledby="portal-hero-title">
    <canvas ref={canvas} aria-hidden="true" />
    <ul ref={orbit} className="space-orbit" aria-label="星场品牌">
        {galaxyArtwork.map(brand => <li key={brand.code} aria-label={brand.name}>
          <BrandLogo code={brand.code} name={brand.name} layout="orbit" label={undefined}/>
        </li>)}
    </ul>
    <button ref={control} type="button" className="space-galaxy-control" hidden={!ready} aria-label="拖动或按方向键转动星场" />
    <div className="space-hero-copy">
      <h1 id="portal-hero-title">品牌运营中台</h1>
      <p>{description}</p>
      <button type="button" className="space-enter" disabled={leaving || actionDisabled} onClick={enter}>{actionLabel} <span aria-hidden="true">↗</span></button>
      {children}
    </div>
  </section>;
}
