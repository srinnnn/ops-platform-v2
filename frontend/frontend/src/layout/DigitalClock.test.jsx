// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import DigitalClock from './DigitalClock.jsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('uses Beijing time, advances across midnight, and clears its timer on unmount', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-10-16T15:59:59Z'));
  const interval = vi.spyOn(window, 'setInterval');
  const clear = vi.spyOn(window, 'clearInterval');
  const { unmount } = render(<DigitalClock />);
  const timer = interval.mock.results[interval.mock.calls.findIndex(([, delay]) => delay === 1000)].value;
  const clock = screen.getByRole('timer');
  expect(clock.getAttribute('aria-label')).toBe('当前时间 2026.10.16 周五 23:59:59');
  act(() => vi.advanceTimersByTime(1000));
  expect(clock.getAttribute('aria-label')).toBe('当前时间 2026.10.17 周六 00:00:00');
  expect(clock.getAttribute('datetime')).toBe('2026-10-16T16:00:00.000Z');
  unmount();
  expect(clear).toHaveBeenCalledWith(timer);
});

it('resynchronizes from the system clock after returning to the tab', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-10-16T01:00:00Z'));
  render(<DigitalClock />);
  vi.setSystemTime(new Date('2026-10-16T03:45:20Z'));
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.getByRole('timer').getAttribute('aria-label')).toContain('11:45:20');
});
