import React from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorkspaceStars from './WorkspaceStars.jsx';
import mountGalaxy from '../pages/galaxy.js';

let frames, media, observer, context, hidden, sequence;
function tick(now) {
  const pending = [...frames.values()];
  frames.clear();
  pending.forEach(callback => callback(now));
}
beforeEach(() => {
  frames = new Map(); sequence = 0;
  media = new EventTarget(); media.matches = false;
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('requestAnimationFrame', callback => { frames.set(++sequence, callback); return sequence; });
  vi.stubGlobal('cancelAnimationFrame', id => frames.delete(id));
  observer = { observe: vi.fn(), disconnect: vi.fn() };
  vi.stubGlobal('ResizeObserver', class { observe = observer.observe; disconnect = observer.disconnect; });
  hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  context = { setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width:800, height:600 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps a sparse subset of welcome orbit positions without stationary daylight specks', () => {
  media.matches = true;
  render(<WorkspaceStars active />);
  tick(0);
  const ivoryPoints = new Set(context.arc.mock.calls.map(([x,y]) => JSON.stringify([x,y])));
  expect(context.fillRect).not.toHaveBeenCalled();
  expect(ivoryPoints.size).toBeGreaterThan(150);
  expect(ivoryPoints.size).toBeLessThan(500);
  context.arc.mockClear();
  const scene = mountGalaxy({ canvas: document.createElement('canvas') });
  scene.redraw(); tick(0);
  const welcomePoints = new Set(context.arc.mock.calls.map(([x,y]) => JSON.stringify([x,y])));
  expect([...ivoryPoints].every(point => welcomePoints.has(point))).toBe(true);
  expect(welcomePoints.size).toBe(3200);
  expect(context.fillRect).toHaveBeenCalledTimes(155);
  scene.dispose();
});

it('rotates at a five minute period and does not jump after returning from a hidden tab', () => {
  const { container } = render(<WorkspaceStars active />);
  const canvas = container.querySelector('canvas');
  tick(0); tick(100);
  const before = Number(canvas.dataset.rotation);
  expect(before).toBeCloseTo(100 * Math.PI * 2 / 300000, 4);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(frames.size).toBe(0);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  tick(10000);
  expect(Number(canvas.dataset.rotation)).toBe(before);
  tick(10100);
  expect(Number(canvas.dataset.rotation)).toBeGreaterThan(before);
});

it('draws a static scene for reduced motion and resumes when the preference changes', () => {
  media.matches = true;
  const { container } = render(<WorkspaceStars active />);
  tick(0);
  expect(container.querySelector('canvas').dataset.rotation).toBe('0.0000');
  expect(frames.size).toBe(0);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  tick(100); tick(200);
  expect(Number(container.querySelector('canvas').dataset.rotation)).toBeGreaterThan(0);
});

it('stops the background on the welcome page while preserving its canvas', () => {
  const { container, rerender } = render(<WorkspaceStars active />);
  const canvas = container.querySelector('canvas');
  tick(0);
  rerender(<WorkspaceStars active={false} />);
  expect(frames.size).toBe(0);
  expect(container.querySelector('canvas')).toBe(canvas);
  fireEvent(document, new Event('visibilitychange'));
  expect(frames.size).toBe(0);
  rerender(<WorkspaceStars active />);
  expect(frames.size).toBe(1);
});

it('cancels pending frames and disconnects observation and listeners when unmounted', () => {
  const add = vi.spyOn(document, 'addEventListener');
  const { unmount } = render(<WorkspaceStars active />);
  const options = add.mock.calls.find(([name]) => name === 'visibilitychange')[2];
  unmount();
  expect(frames.size).toBe(0);
  expect(observer.disconnect).toHaveBeenCalledOnce();
  expect(options.signal.aborted).toBe(true);
});

it('preserves welcome assembly, rotation, pause and replay defaults', () => {
  const canvas = document.createElement('canvas');
  const spin = document.createElement('button');
  spin.append(document.createElement('span'));
  const replay = document.createElement('button');
  const scene = mountGalaxy({ canvas, spin, replay });
  scene.redraw(); tick(0);
  expect(canvas.dataset.assembly).toBe('assembling');
  tick(3250); tick(3290);
  expect(Number(canvas.dataset.rotation)).toBeCloseTo(40 * Math.PI * 2 / 32000, 4);
  fireEvent.click(spin); tick(3330);
  expect(frames.size).toBe(0);
  expect(spin.getAttribute('aria-label')).toBe('继续自动旋转');
  fireEvent.click(replay); tick(3400);
  expect(canvas.dataset.assembly).toBe('assembling');
  expect(canvas.dataset.rotation).toBe('0.0000');
  scene.dispose();
});
