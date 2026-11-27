// @vitest-environment jsdom
import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import GradientWaves from './GradientWaves.jsx';

vi.mock('ogl', () => ({
  Renderer: class {
    constructor() { throw new Error('WebGL 2 unavailable'); }
  },
  Program: class {},
  Mesh: class {},
  Triangle: class {},
}));

describe('GradientWaves', () => {
  it('reports renderer failure so the login page can keep its static background', () => {
    const onError = vi.fn();
    const { container } = render(<GradientWaves onError={onError} />);
    expect(container.querySelector('.gradient-waves-container')).not.toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0].message).toBe('WebGL 2 unavailable');
  });
});
