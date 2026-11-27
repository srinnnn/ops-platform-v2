import { expect, it } from 'vitest';
import { categoryGradient, compactTreemap, treemapLayout } from './geometry.js';

it('preserves every positive value and its proportional area on desktop and mobile without overlaps', () => {
  const rows = Array.from({ length: 43 }, (_, i) => ({ id: `w${i}`, hours: i === 42 ? .5 : (43 - i) * 12.5 }));
  const total = rows.reduce((sum, row) => sum + row.hours, 0);
  for (const [width, height] of [[1120, 440], [290, 360], [650, 440]]) {
    const nodes = treemapLayout([...rows, { id: 'empty', hours: 0 }], width, height);
    expect(nodes).toHaveLength(43);
    nodes.forEach((node, index) => {
      expect(node.width * node.height / (width * height)).toBeCloseTo(node.hours / total, 9);
      expect(node.x).toBeGreaterThanOrEqual(-.00001);
      expect(node.y).toBeGreaterThanOrEqual(-.00001);
      expect(node.x + node.width).toBeLessThanOrEqual(width + .00001);
      expect(node.y + node.height).toBeLessThanOrEqual(height + .00001);
      nodes.slice(index + 1).forEach(other => {
        const overlapX = Math.min(node.x + node.width, other.x + other.width) - Math.max(node.x, other.x);
        const overlapY = Math.min(node.y + node.height, other.y + other.height) - Math.max(node.y, other.y);
        expect(overlapX <= .00001 || overlapY <= .00001).toBe(true);
      });
    });
  }
  expect(treemapLayout([], 200, 440)).toEqual([]);
  expect(treemapLayout(rows, 0, 440)).toEqual([]);
});

it('centers each short blend on the true category boundary and protects narrow segments', () => {
  const segments = [{ color: '#014b7d', hours: 50 }, { color: '#3795d1', hours: 50 }];
  expect(categoryGradient(segments, 300)).toBe('linear-gradient(90deg, #014b7d 0%, #014b7d 49.5%, #3795d1 50.5%, #3795d1 100%)');
  const gradient = categoryGradient([{ color: 'navy', hours: 1 }, { color: 'green', hours: 999 }], 100);
  expect(gradient).toContain('navy 0.075%');
  expect(gradient).toContain('green 0.125%');
  expect(categoryGradient([], 100)).toBe('none');
});

it('recalculates all tile areas including Other after data or container dimensions change', () => {
  const rows = Array.from({ length: 43 }, (_, i) => ({ id: `item${i}`, name: `事项${i}`, category: 'P1', hours: i > 30 ? .1 : 100 - i * 2 }));
  for (const [width, height] of [[1110, 440], [290, 360]]) {
    const nodes = compactTreemap(rows, width, height);
    const other = nodes.find(node => node.isOther);
    expect(other).toBeTruthy();
    expect(nodes.filter(node => node.isOther)).toHaveLength(1);
    expect(nodes.at(-1).isOther).toBe(true);
    const total = rows.reduce((sum, row) => sum + row.hours, 0);
    nodes.forEach(node => expect(node.width * node.height / (width * height)).toBeCloseTo(node.hours / total, 8));
    expect(nodes.reduce((sum, node) => sum + node.hours, 0)).toBeCloseTo(rows.reduce((sum, row) => sum + row.hours, 0), 8);
    expect([...nodes.filter(node => !node.isOther), ...other.items].map(row => row.id).sort()).toEqual(rows.map(row => row.id).sort());
  }
  const first = compactTreemap(rows, 1110, 440);
  const updated = rows.map((row, i) => ({...row, hours:i === 0 ? row.hours * 5 : row.hours}));
  const second = compactTreemap(updated, 1110, 440);
  expect(second.find(node=>node.id === 'item0').area).toBeGreaterThan(first.find(node=>node.id === 'item0').area);
});
