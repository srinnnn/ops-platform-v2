import React, { useEffect, useState } from 'react';

const MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const prefersReducedMotion = () =>
  typeof window.matchMedia === 'function' && window.matchMedia(MOTION_QUERY).matches;

export default function LoginBackdrop() {
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [failed, setFailed] = useState(false);
  const [Waves, setWaves] = useState(null);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia(MOTION_QUERY);
    const update = () => setReducedMotion(query.matches);
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);

  useEffect(() => {
    if (reducedMotion || failed || Waves) return undefined;
    let active = true;
    import('./GradientWaves.jsx')
      .then(module => {
        if (active) setWaves(() => module.default);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => { active = false; };
  }, [reducedMotion, failed, Waves]);

  return <div className="login-backdrop" aria-hidden="true">
    {!reducedMotion && !failed && Waves && <Waves
      horizonColor="#3795d1"
      waveColor="#014b7d"
      crestColor="#59dc9d"
      speed={0.7}
      amplitude={4}
      waveScale={0.55}
      waveRatio={0.9}
      swell={35}
      turbulence={20}
      tilt={1.11}
      zoom={1}
      height={5.5}
      fogDepth={15}
      detail="medium"
      brightness={1.05}
      opacity={1}
      grain
      grainIntensity={0.05}
      mouseInteraction
      parallaxStrength={0.5}
      onError={() => setFailed(true)}
    />}
  </div>;
}
