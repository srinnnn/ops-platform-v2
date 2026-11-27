// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import HorizontalCarousel from './HorizontalCarousel.jsx';

const preference = vi.hoisted(() => ({ reduce: false }));
vi.mock('motion/react', async importOriginal => ({ ...await importOriginal(), useReducedMotion: () => preference.reduce }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); preference.reduce = false; });

const brands = (count, onSelect) => Array.from({ length: count }, (_, index) => <button key={index} onClick={() => onSelect?.(index)}>品牌 {index + 1}</button>);

function measure(viewport, count, width = 320) {
  Object.defineProperties(viewport, { clientWidth: { value: width, configurable: true }, scrollWidth: { value: count * 100, configurable: true }, scrollLeft: { value: 0, writable: true, configurable: true } });
  viewport.getBoundingClientRect = () => ({ left: 0, right: width });
  Object.defineProperty(viewport.querySelector('.carousel-track'), 'offsetWidth', { value: count * 100, configurable: true });
  Array.from(viewport.querySelectorAll('button')).forEach((item, index) => {
    Object.defineProperty(item, 'offsetLeft', { value: index * 100, configurable: true });
    item.getBoundingClientRect = () => ({ left: index * 100 - viewport.scrollLeft, right: (index + 1) * 100 - viewport.scrollLeft });
  });
}

function setup(onSelect = vi.fn()) {
  render(<HorizontalCarousel label="选择品牌">{brands(16, onSelect)}</HorizontalCarousel>);
  const viewport = screen.getByRole('group', { name: '选择品牌' });
  measure(viewport, 16);
  viewport.scrollBy = vi.fn(({ left }) => { viewport.scrollLeft = Math.min(1280, Math.max(0, viewport.scrollLeft + left)); fireEvent.scroll(viewport); });
  viewport.setPointerCapture = vi.fn();
  viewport.hasPointerCapture = vi.fn(() => false);
  fireEvent(window, new Event('resize'));
  return viewport;
}

it('browses more than five brands, updates edge controls, and reveals keyboard focus', async () => {
  const viewport = setup();
  expect(screen.getAllByRole('button', { name: /^品牌 / })).toHaveLength(16);
  expect(screen.getByRole('button', { name: '上一组品牌' }).disabled).toBe(true);
  expect(screen.getByText('第 1–4 个 / 共 16 个品牌')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下一组品牌' }));
  await waitFor(() => expect(viewport.scrollLeft).toBeGreaterThan(0));
  expect(screen.getByRole('button', { name: '上一组品牌' }).disabled).toBe(false);
  viewport.scrollLeft = 1280;
  fireEvent.scroll(viewport);
  expect(screen.getByRole('button', { name: '下一组品牌' }).disabled).toBe(true);
  const first = screen.getByRole('button', { name: '品牌 1' });
  first.focus();
  fireEvent.keyDown(first, { key: 'End' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '品牌 16' }));
  fireEvent.keyDown(document.activeElement, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '品牌 15' }));
});

function pointerEvents() {
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    constructor(type, options) { super(type, options); this.pointerId = options.pointerId; this.pointerType = options.pointerType; }
  });
}

it('drags the strip without selecting a card, then allows a normal click', () => {
  pointerEvents();
  const onSelect = vi.fn();
  const viewport = setup(onSelect);
  const first = screen.getByRole('button', { name: '品牌 1' });
  const pointer = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 200, clientY: 50 };
  fireEvent.pointerDown(first, pointer);
  fireEvent.pointerMove(viewport, { ...pointer, clientX: 40 });
  fireEvent.pointerUp(viewport, { ...pointer, clientX: 40 });
  fireEvent.click(first, { detail: 1 });
  expect(viewport.scrollLeft).toBe(160);
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.pointerDown(first, pointer);
  fireEvent.pointerUp(first, pointer);
  fireEvent.click(first, { detail: 1 });
  expect(onSelect).toHaveBeenCalledWith(0);
});

it('continues moving after a quick release and settles within the content bounds', async () => {
  pointerEvents();
  const viewport = setup();
  const pointer = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 200, clientY: 50 };
  fireEvent.pointerDown(viewport, pointer);
  fireEvent.pointerMove(viewport, { ...pointer, clientX: 80 });
  expect(viewport.scrollLeft).toBe(120);
  fireEvent.pointerUp(viewport, { ...pointer, clientX: 80 });
  await waitFor(() => expect(viewport.scrollLeft).toBeGreaterThan(140));
  await waitFor(() => expect(viewport.dataset.settling).toBeUndefined(), { timeout: 2500 });
  expect(viewport.scrollLeft).toBeGreaterThan(120);
  expect(viewport.scrollLeft).toBeLessThanOrEqual(1280);
});

it('resists pulling past the edge and springs back without selecting a card', async () => {
  pointerEvents();
  const onSelect = vi.fn();
  const viewport = setup(onSelect);
  const track = viewport.querySelector('.carousel-track');
  const pointer = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 50 };
  fireEvent.pointerDown(viewport, pointer);
  fireEvent.pointerMove(viewport, { ...pointer, clientX: 300 });
  expect(viewport.scrollLeft).toBe(0);
  await waitFor(() => expect(track.style.transform).toMatch(/translateX\(/));
  const distance = Number(track.style.transform.match(/translateX\(([-\d.]+)px/)[1]);
  expect(distance).toBeGreaterThan(0);
  expect(distance).toBeLessThan(44);
  fireEvent.pointerCancel(viewport, { ...pointer, clientX: 300 });
  await waitFor(() => expect(track.style.transform).toBe('none'), { timeout: 2000 });
  expect(onSelect).not.toHaveBeenCalled();
});

it('recalculates when more brands arrive and when the viewport fits every brand', () => {
  preference.reduce = true;
  const view = render(<HorizontalCarousel label="选择品牌">{brands(5)}</HorizontalCarousel>);
  const viewport = screen.getByRole('group', { name: '选择品牌' });
  measure(viewport, 5, 800);
  fireEvent(window, new Event('resize'));
  expect(screen.getByText('已显示全部 5 个品牌')).toBeTruthy();
  expect(screen.getByRole('button', { name: '下一组品牌' }).disabled).toBe(true);
  Object.defineProperty(viewport, 'scrollWidth', { value: 2000, configurable: true });
  view.rerender(<HorizontalCarousel label="选择品牌">{brands(20)}</HorizontalCarousel>);
  measure(viewport, 20, 800);
  fireEvent(window, new Event('resize'));
  expect(screen.getByText('第 1–8 个 / 共 20 个品牌')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下一组品牌' }));
  expect(viewport.scrollLeft).toBe(600);
  expect(viewport.dataset.settling).toBeUndefined();
  measure(viewport, 20, 2200);
  fireEvent(window, new Event('resize'));
  expect(screen.getByText('已显示全部 20 个品牌')).toBeTruthy();
});

it('still responds to mouse dragging with edge feedback when every card fits', async () => {
  pointerEvents();
  const onSelect = vi.fn();
  const viewport = setup(onSelect);
  measure(viewport, 16, 2000);
  fireEvent(window, new Event('resize'));
  const pointer = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 200, clientY: 50 };
  fireEvent.pointerDown(viewport, pointer);
  fireEvent.pointerMove(viewport, { ...pointer, clientX: 300 });
  const track = viewport.querySelector('.carousel-track');
  await waitFor(() => expect(track.style.transform).toMatch(/translateX\(/));
  expect(viewport.scrollLeft).toBe(0);
  fireEvent.pointerUp(viewport, { ...pointer, clientX: 300 });
  fireEvent.click(screen.getByRole('button', { name: '品牌 1' }), { detail: 1 });
  expect(onSelect).not.toHaveBeenCalled();
  await waitFor(() => expect(track.style.transform).toBe('none'), { timeout: 2000 });
});

it('does not treat translated edge feedback as additional brands to browse', () => {
  const viewport = setup();
  // Browsers can include a translated track in scrollWidth during rubber band feedback.
  Object.defineProperty(viewport, 'scrollWidth', { value: 1800, configurable: true });
  viewport.scrollLeft = 1280;
  fireEvent.scroll(viewport);
  expect(screen.getByRole('button', { name: '下一组品牌' }).disabled).toBe(true);
  expect(screen.getByText('已到末尾，可向左返回')).toBeTruthy();
});
