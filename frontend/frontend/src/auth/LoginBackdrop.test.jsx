// @vitest-environment jsdom
import React from 'react';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LoginBackdrop from './LoginBackdrop.jsx';

vi.mock('./GradientWaves.jsx', () => ({
  default: props => <div data-testid="gradient-waves" data-props={JSON.stringify(props)} />,
}));

afterEach(() => vi.unstubAllGlobals());

describe('LoginBackdrop', () => {
  it('keeps a static background when reduced motion is requested', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const { container } = render(<LoginBackdrop />);
    expect(container.querySelector('.login-backdrop')).not.toBeNull();
    expect(container.querySelector('.gradient-waves-container')).toBeNull();
  });

  it('uses the selected React Bits color and wave parameters', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const { findByTestId } = render(<LoginBackdrop />);
    const props = JSON.parse((await findByTestId('gradient-waves')).dataset.props);
    expect(props).toMatchObject({
      horizonColor: '#3795d1',
      waveColor: '#014b7d',
      crestColor: '#59dc9d',
      speed: 0.7,
      amplitude: 4,
      waveScale: 0.55,
      waveRatio: 0.9,
      swell: 35,
      turbulence: 20,
      tilt: 1.11,
      zoom: 1,
      height: 5.5,
      fogDepth: 15,
      detail: 'medium',
      brightness: 1.05,
      opacity: 1,
      grain: true,
      grainIntensity: 0.05,
      mouseInteraction: true,
      parallaxStrength: 0.5,
    });
  });
});
