// Canvas scene adapted from the approved Portal design preview.
export default function mountGalaxy({canvas, control, spin, replay, orbit, appearance = 'welcome', rotationPeriod = 32000, active = true}) {
  if (!window.ResizeObserver || !window.matchMedia) return null;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const events = new AbortController();
  const { signal } = events;
  const listen = (element, type, callback) => element?.addEventListener(type, callback, { signal });
  let departure = null;
  let seed = 84;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const daylight = appearance === 'ivory';
  const tones = daylight ? ['#7d91aa','#b4a48b','#77959a','#546f8c'] : ['#8bcaff','#59dc9d','#3795d1','#dcf3ff'];
  const particles = Array.from({ length: 3200 }, () => ({
    t: random(), spread:(random() + random() - 1) * .16, phase:random() * 6.28,
    lane:Math.floor(random() * 3), light:random(), radius:random(), freeX:random(), freeY:random()
  }));
  const backdrop = Array.from({ length:155 }, () => [random(), random(), random()]);
  const duration = 3250;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const pointer = { x:0, y:0, active:false };
  let frame = 0;
  let enabled = active, lastPaint = -Infinity;
  let started = null;
  let rotation = 0, lastFrame = null, autoSpin = true;
  let yaw = 0, tilt = 0, targetYaw = 0, targetTilt = 0, force = 0;
  let drag = null;

  function requestDraw() {
    if (!frame && enabled && !document.hidden) frame = requestAnimationFrame(draw);
  }
  function draw(now) {
    frame = 0;
    if (document.hidden || !enabled) return;
    // The decorative workspace uses the same scene at 20 fps; the welcome scene is unchanged.
    if (daylight && now - lastPaint < 50) { requestDraw(); return; }
    lastPaint = now;
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    started ??= now;
    const progress = daylight || reduced.matches ? 1 : clamp((now - started) / duration, 0, 1);
    const settle = progress * progress * (3 - 2 * progress);
    const exit = departure === null ? 0 : clamp((now - departure) / 500, 0, 1);
    const spinning = autoSpin && !reduced.matches && progress === 1 && !drag && departure === null;
    if (spinning && lastFrame !== null) {
      rotation = (rotation + Math.min(now - lastFrame, daylight ? 100 : 40) * Math.PI * 2 / rotationPeriod) % (Math.PI * 2);
    }
    lastFrame = spinning ? now : null;
    canvas.dataset.rotation = rotation.toFixed(4);
    canvas.dataset.assembly = progress < 1 ? 'assembling' : 'settled';
    yaw += (targetYaw - yaw) * .17;
    tilt += (targetTilt - tilt) * .17;
    force += ((pointer.active ? 1 : 0) - force) * .2;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pixelsWide = Math.round(width * dpr), pixelsHigh = Math.round(height * dpr);
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
    }
    context.setTransform(dpr,0,0,dpr,0,0);
    context.clearRect(0,0,width,height);
    const wide = width > 620;
    const originX = width * .5;
    const originY = height * .5;
    const scale = Math.min(width * .66, height * (wide ? .91 : .78));
    const cos = Math.cos(.36 + yaw), sin = Math.sin(.36 + yaw);
    // Static specks read as dust on a light surface; daylight keeps only orbiting stars.
    for (const [x,y,alpha] of daylight ? [] : backdrop) {
      context.globalAlpha = alpha * .35 * (1 - exit);
      context.fillStyle = '#9acfed';
      context.fillRect(x * width, y * height, 1.15, 1.15);
    }
    for (const point of particles) {
      // Keep the welcome geometry, but omit its faint subpixel dust in daylight.
      if (daylight && (point.radius < .84 || point.light < .35)) continue;
      const angle = point.t * 8.35 + point.lane * Math.PI * 2 / 3 + rotation;
      const radius = .16 + point.t * .86 + point.spread;
      const dx = Math.cos(angle) * radius;
      const dy = Math.sin(angle) * radius * .62;
      const orbitX = originX + (dx * cos + dy * sin + Math.sin(point.phase) * sin * .19) * scale;
      const orbitY = originY + ((dy * cos - dx * sin) * Math.cos(tilt) + Math.sin(point.phase) * (.052 + tilt * .21)) * scale;
      let x = orbitX * settle + point.freeX * width * (1 - settle);
      let y = orbitY * settle + point.freeY * height * (1 - settle);
      const px = x - pointer.x, py = y - pointer.y;
      const distance = Math.hypot(px, py);
      const push = Math.max(0, 1 - distance / 105) ** 2 * force * settle * (drag ? 52 : 32);
      x += px / Math.max(distance, 1) * push;
      y += py / Math.max(distance, 1) * push;
      x += (x - originX) * exit * 1.65 + (point.freeX - .5) * width * exit * .28;
      y += (y - originY) * exit * 1.65 + (point.freeY - .5) * height * exit * .28;
      const glint = 1 + Math.sin(point.phase + progress * 14) * (1 - settle) * .22;
      context.globalAlpha = (.1 + point.light * .69) * (1 - point.t * .4) * (.55 + settle * .45) * glint * (1 - exit ** 2);
      if (daylight) context.globalAlpha = (.42 + point.light * .45) * (1 - point.t * .25);
      context.fillStyle = tones[point.radius > .91 ? 3 : point.lane];
      const starRadius = daylight ? .8 + (point.radius - .84) * 5 : .32 + point.radius ** 7 * 1.65;
      context.beginPath();
      context.arc(x, y, starRadius, 0, Math.PI * 2);
      context.fill();
      if (daylight) {
        context.fillStyle = '#fffefa';
        context.beginPath();
        context.arc(x, y, starRadius * .46, 0, Math.PI * 2);
        context.fill();
        if (point.radius > .97 && point.light > .6) {
          context.strokeStyle = tones[3];
          context.lineWidth = .65;
          context.globalAlpha *= .65;
          context.beginPath();
          context.moveTo(x - 3.5, y); context.lineTo(x + 3.5, y);
          context.moveTo(x, y - 3.5); context.lineTo(x, y + 3.5);
          context.stroke();
        }
      }
    }
    const marks = orbit ? [...orbit.children] : [];
    // Two elliptical orbits use the same rotation and drag state as the stars.
    // Keep wordmarks upright and leave the central heading clear.
    const rings = marks.length > 12 ? 2 : 1;
    marks.forEach((mark, index) => {
      const ring = index % rings;
      const count = Math.ceil((marks.length - ring) / rings);
      const angle = Math.floor(index / rings) / count * Math.PI * 2 + rotation + yaw + ring * .24;
      const rx = width * (ring ? .34 : .43);
      const ry = height * (ring ? .28 : .40);
      const x = originX + Math.cos(angle) * rx * (1 + exit);
      const y = originY + Math.sin(angle) * ry * Math.cos(tilt * .5) * (1 + exit);
      mark.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
      // Compact screens fade marks passing behind the central call to action.
      const central = Math.abs(x-originX) < Math.min(300,width*.44) && Math.abs(y-originY) < 140;
      mark.style.opacity = central ? '0' : String(.56 + (Math.sin(angle) + 1) * .18);
    });
    if (orbit) orbit.style.opacity = String((.6 + settle * .4) * (1 - exit));
    context.globalAlpha = 1;
    if (!reduced.matches && (spinning || progress < 1 || (departure !== null && exit < 1) || Math.abs(targetYaw-yaw) + Math.abs(targetTilt-tilt) > .002 || Math.abs(Number(pointer.active)-force) > .01)) requestDraw();
  }

  function updatePointer(event) {
    const rect = canvas.getBoundingClientRect();
    pointer.x = event.clientX - rect.left;
    pointer.y = event.clientY - rect.top;
    pointer.active = true;
  }
  function resetView() {
    drag = null;
    pointer.active = false;
    targetYaw = targetTilt = 0;
    requestDraw();
  }
  listen(control, 'pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    control.setPointerCapture(event.pointerId);
    drag = { id:event.pointerId, x:event.clientX, y:event.clientY };
    updatePointer(event);
    requestDraw();
  });
  listen(control, 'pointermove', event => {
    if (!event.isPrimary || (drag ? drag.id !== event.pointerId : event.pointerType !== 'mouse')) return;
    updatePointer(event);
    if (drag) {
      targetYaw = clamp(targetYaw + (event.clientX - drag.x) * .012, -1.15, 1.15);
      targetTilt = clamp(targetTilt + (event.clientY - drag.y) * .012, -.95, .95);
      drag.x = event.clientX;
      drag.y = event.clientY;
    }
    requestDraw();
  });
  for (const event of ['pointerup','pointercancel','lostpointercapture']) {
    listen(control, event, ({ pointerId }) => { if (drag?.id === pointerId) resetView(); });
  }
  listen(control, 'pointerleave', () => { if (!drag) resetView(); });
  listen(control, 'blur', resetView);
  listen(control, 'keydown', event => {
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Escape'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Escape') return resetView();
    if (event.key === 'ArrowLeft') targetYaw -= .22;
    if (event.key === 'ArrowRight') targetYaw += .22;
    if (event.key === 'ArrowUp') targetTilt -= .22;
    if (event.key === 'ArrowDown') targetTilt += .22;
    targetYaw = clamp(targetYaw,-1.15,1.15);
    targetTilt = clamp(targetTilt,-.95,.95);
    requestDraw();
  });
  listen(spin, 'click', () => {
    autoSpin = !autoSpin;
    lastFrame = null;
    const label = autoSpin ? '暂停自动旋转' : '继续自动旋转';
    spin.title = label;
    spin.setAttribute('aria-label', label);
    spin.firstElementChild.textContent = autoSpin ? '⏸' : '▶';
    requestDraw();
  });
  listen(replay, 'click', () => {
    started = null;
    rotation = 0;
    lastFrame = null;
    yaw = tilt = force = 0;
    resetView();
  });
  listen(reduced, 'change', () => {
    lastFrame = null;
    yaw = tilt = force = 0;
    if (reduced.matches) started = performance.now() - duration;
    resetView();
  });
  function updateVisibility() {
    lastFrame = null;
    if (document.hidden) {
      cancelAnimationFrame(frame);
      frame = 0;
    } else {
      requestDraw();
    }
  }
  listen(document, 'visibilitychange', updateVisibility);
  const observer = new ResizeObserver(requestDraw);
  observer.observe(canvas);
  return {
    redraw: requestDraw,
    setActive(value) {
      enabled = value;
      lastFrame = null;
      lastPaint = -Infinity;
      if (enabled) requestDraw();
      else { cancelAnimationFrame(frame); frame = 0; }
    },
    depart() {
      departure = performance.now();
      requestDraw();
    },
    dispose() {
      events.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
