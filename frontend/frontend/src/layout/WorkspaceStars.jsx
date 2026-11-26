import React, { useEffect, useRef } from 'react';
import mountGalaxy from '../pages/galaxy.js';

export default function WorkspaceStars({ active }) {
  const canvasRef = useRef(null);
  const sceneRef = useRef(null);
  useEffect(() => {
    const scene = mountGalaxy({ canvas: canvasRef.current, appearance: 'ivory', rotationPeriod: 300000, active: false });
    sceneRef.current = scene;
    return () => { scene?.dispose(); sceneRef.current = null; };
  }, []);
  useEffect(() => { sceneRef.current?.setActive(active); }, [active]);
  return <div className="workspace-stars" aria-hidden="true"><canvas ref={canvasRef} /></div>;
}
