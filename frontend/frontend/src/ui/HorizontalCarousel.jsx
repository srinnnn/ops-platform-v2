// Adapted from Aceternity Apple Cards Carousel: native scrolling and edge controls.
import React, { useEffect, useId, useRef, useState } from 'react';
import { animate, motion, useMotionValue, useReducedMotion } from 'motion/react';
import UiIcon from './UiIcon.jsx';
import './HorizontalCarousel.css';

export default function HorizontalCarousel({ children, label, viewportClassName = '' }) {
  const viewport = useRef(null);
  const drag = useRef(null);
  const suppressClick = useRef(false);
  const resetClick = useRef(null);
  const track = useRef(null);
  const animation = useRef(null);
  const rebound = useRef(null);
  const offset = useMotionValue(0);
  const [position, setPosition] = useState({ left: false, right: false, first: 1, last: 0 });
  const id = useId();
  const reduceMotion = useReducedMotion();
  const count = React.Children.count(children);
  const scrollLimit = () => {
    const element = viewport.current;
    const styles = getComputedStyle(element);
    // Translated edge feedback must not change the measured scroll boundary.
    return Math.max(0, track.current.offsetWidth + (parseFloat(styles.paddingLeft) || 0) + (parseFloat(styles.paddingRight) || 0) - element.clientWidth);
  };
  const updateEdges = () => {
    const element = viewport.current;
    if (!element) return;
    const left = element.scrollLeft > 1;
    const max = scrollLimit();
    const right = element.scrollLeft < max - 1;
    const bounds = element.getBoundingClientRect();
    const items = Array.from(track.current?.children || []);
    const visibleItems = items.map((item, index) => ({ index, bounds: item.getBoundingClientRect() })).filter(item => item.bounds.right > bounds.left + 5 && item.bounds.left < bounds.right - 5);
    const next = { left, right, first: visibleItems[0]?.index + 1 || 1, last: visibleItems.at(-1)?.index + 1 || count };
    setPosition(previous => Object.keys(next).every(key => previous[key] === next[key]) ? previous : next);
  };
  const stopMotion = () => {
    animation.current?.stop();
    rebound.current?.stop();
    animation.current = null;
    rebound.current = null;
    if (viewport.current) delete viewport.current.dataset.settling;
  };
  useEffect(() => {
    const resize = () => {
      stopMotion();
      offset.set(0);
      drag.current = null;
      if (viewport.current) delete viewport.current.dataset.dragging;
      updateEdges();
    };
    resize();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    if (viewport.current) observer?.observe(viewport.current);
    if (track.current) observer?.observe(track.current);
    window.addEventListener('resize', resize);
    return () => { observer?.disconnect(); window.removeEventListener('resize', resize); };
  }, [count]);
  useEffect(() => {
    if (reduceMotion) { stopMotion(); offset.set(0); }
    return () => { stopMotion(); window.clearTimeout(resetClick.current); };
  }, [reduceMotion]);

  const settle = (target, velocity = 0) => {
    const element = viewport.current;
    stopMotion();
    element.dataset.settling = 'true';
    const max = scrollLimit();
    const destination = Math.max(0, Math.min(max, target));
    if (reduceMotion) { element.scrollLeft = destination; offset.set(0); delete element.dataset.settling; updateEdges(); return; }
    let pending = 2;
    const complete = () => { if (--pending === 0) { delete element.dataset.settling; updateEdges(); } };
    rebound.current = animate(offset, 0, { type: 'spring', stiffness: 320, damping: 28, onComplete: complete });
    animation.current = animate(element.scrollLeft, destination, {
      type: 'spring', stiffness: 130, damping: 28, mass: .85, velocity, restDelta: .5, restSpeed: 5,
      onUpdate: value => { element.scrollLeft = Math.max(0, Math.min(max, value)); updateEdges(); },
      onComplete: complete,
    });
  };
  const snapTarget = target => {
    const element = viewport.current;
    const max = scrollLimit();
    const stops = [0, max, ...Array.from(track.current.children, item => Math.max(0, Math.min(max, item.offsetLeft)))];
    return stops.reduce((nearest, value) => Math.abs(value - target) < Math.abs(nearest - target) ? value : nearest, 0);
  };

  const scroll = direction => {
    const element = viewport.current;
    if (element) settle(snapTarget(element.scrollLeft + direction * Math.max(200, element.clientWidth * .75)));
  };
  const pointerDown = event => {
    if (event.pointerType === 'touch') { stopMotion(); offset.set(0); return; }
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const element = event.currentTarget;
    if (!count) return;
    stopMotion();
    offset.set(0);
    window.clearTimeout(resetClick.current);
    suppressClick.current = false;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: element.scrollLeft, lastX: event.clientX, time: performance.now(), velocity: 0, moved: false };
  };
  const pointerMove = event => {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    const dx = event.clientX - state.x;
    if (!state.moved) {
      if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(event.clientY - state.y)) return;
      state.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.dataset.dragging = 'true';
    }
    event.preventDefault();
    const element = event.currentTarget;
    const desired = state.left - dx;
    const max = scrollLimit();
    element.scrollLeft = Math.max(0, Math.min(max, desired));
    const excess = element.scrollLeft - desired;
    offset.set(reduceMotion ? 0 : Math.sign(excess) * 44 * (1 - Math.exp(-Math.abs(excess) / 150)));
    const now = performance.now();
    const elapsed = Math.max(8, now - state.time);
    state.velocity = state.velocity * .25 + (state.lastX - event.clientX) / elapsed * 1000 * .75;
    state.lastX = event.clientX;
    state.time = now;
    suppressClick.current = true;
    updateEdges();
  };
  const pointerEnd = event => {
    const state = drag.current;
    if (state?.id !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (state.moved) event.currentTarget.dataset.settling = 'true';
    delete event.currentTarget.dataset.dragging;
    if (state.moved) {
      const velocity = event.type === 'pointerup' && performance.now() - state.time < 100 ? Math.max(-2200, Math.min(2200, state.velocity)) : 0;
      const target = reduceMotion ? event.currentTarget.scrollLeft : snapTarget(event.currentTarget.scrollLeft + velocity * .18);
      settle(target, velocity);
    }
    resetClick.current = window.setTimeout(() => { suppressClick.current = false; }, 0);
    updateEdges();
  };
  const revealFocus = event => {
    const element = viewport.current;
    stopMotion();
    offset.set(0);
    const bounds = element.getBoundingClientRect();
    const target = event.target.getBoundingClientRect();
    const delta = target.left < bounds.left ? target.left - bounds.left - 5 : target.right > bounds.right ? target.right - bounds.right + 5 : 0;
    if (delta) element.scrollBy({ left: delta, behavior: reduceMotion ? 'auto' : 'smooth' });
  };
  const keyDown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(viewport.current.querySelectorAll('button:not(:disabled)'));
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowRight' ? 1 : -1)));
    buttons[next]?.focus();
  };
  const overflow = position.left || position.right;
  return <div className="horizontal-carousel" data-left={position.left} data-right={position.right} data-overflow={overflow} data-draggable={count > 0}>
    <div className="carousel-viewport-frame">
      <motion.div layoutScroll id={id} ref={viewport} role="group" aria-label={label} aria-describedby={`${id}-status`} className={`carousel-viewport ${viewportClassName}`} onDragStart={event => event.preventDefault()} onScroll={updateEdges} onWheel={() => { stopMotion(); offset.set(0); }} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onLostPointerCapture={pointerEnd} onFocusCapture={revealFocus} onKeyDown={keyDown} onClickCapture={event => { if (suppressClick.current && event.detail !== 0) { event.preventDefault(); event.stopPropagation(); } }}><motion.div className="carousel-track" ref={track} style={{ x: offset }}>{children}</motion.div></motion.div>
    </div>
    {count > 0 && <div className="carousel-navigation"><div className="carousel-status" id={`${id}-status`}><strong>{overflow ? `第 ${position.first}–${position.last} 个 / 共 ${count} 个品牌` : `已显示全部 ${count} 个品牌`}</strong>{overflow && <span>{position.right ? '左右拖动，查看更多' : '已到末尾，可向左返回'}</span>}</div><div className="carousel-actions"><button type="button" aria-label="上一组品牌" aria-controls={id} disabled={!position.left} onClick={() => scroll(-1)}><UiIcon name="arrow" /></button><button type="button" aria-label="下一组品牌" aria-controls={id} disabled={!position.right} onClick={() => scroll(1)}><UiIcon name="arrow" /></button></div></div>}
  </div>;
}
