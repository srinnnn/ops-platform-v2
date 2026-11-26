// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { BrandProjects } from './pages/WorkbenchPage.jsx';

afterEach(cleanup);
const brands = [
  {code: 'ANTA', name: 'ANTA', applications: [{id: 'weekly', name: '安踏周报', description: '周报', service_type: 'weekly', url: 'http://127.0.0.1:19101/#/weekly'}, {id: 'dam', name: '安踏 DAM', description: '素材', service_type: 'dam', url: 'http://127.0.0.1:19103/?brand=ANTA'}]},
  {code: 'GELUNBIYA', name: '哥伦比亚', applications: [{id: 'dam', name: '哥伦比亚 DAM', description: '素材', service_type: 'dam', url: 'http://127.0.0.1:19103/?brand=GELUNBIYA'}]},
  {code: 'BIORE', name: 'Biore 碧柔', applications: [{id: 'biore-daily-report', name: '碧柔日报', description: '官方旗舰店日报采集、校验与制作。', service_type: 'biore', url: 'https://example.invalid/synthetic-daily'}]},
  {code: 'ECCO', name: 'ECCO', applications: []},
];

it('展示品牌对应功能并使用独立标签页，不在品牌间混用入口', () => {
  function Demo() { const [brand, setBrand] = React.useState('ANTA'); return <BrandProjects brands={brands} selected={brand} onSelect={setBrand} />; }
  render(<Demo />);
  expect(screen.getAllByRole('img', {name: 'ANTA Logo'})).toHaveLength(2);
  expect(screen.getByRole('link', {name: /安踏周报/}).getAttribute('href')).toContain('#/weekly');
  fireEvent.click(screen.getByRole('button', {name: '选择品牌：哥伦比亚'}));
  expect(screen.queryByRole('link', {name: /安踏周报/})).toBeNull();
  const link = screen.getByRole('link', {name: /哥伦比亚 DAM/});
  expect(link.getAttribute('href')).toContain('brand=GELUNBIYA');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toContain('noopener');
  expect(screen.getByRole('img', {name: '哥伦比亚 Logo'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: '选择品牌：Biore 碧柔'}));
  const biore = screen.getByRole('link', {name: /碧柔日报/});
  expect(biore.getAttribute('href')).toBe('https://example.invalid/synthetic-daily');
  expect(biore.getAttribute('target')).toBe('_blank');
  expect(biore.getAttribute('rel')).toContain('noopener');
  expect(screen.getByText('日报服务')).toBeTruthy();
  expect(screen.getByRole('img', {name: 'Biore 碧柔 Logo'})).toBeTruthy();
  expect(screen.queryByRole('link', {name: /安踏周报/})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: '选择品牌：ECCO'}));
  expect(screen.getByText('该品牌项目正在建设中，敬请期待')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});
