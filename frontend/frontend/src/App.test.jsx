// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { BrandProjects } from './pages/WorkbenchPage.jsx';

afterEach(cleanup);
const brands = [
  {code: 'sample-one', name: '测试门店甲', applications: [{id: 'weekly', name: '测试门店甲周报', description: '周报', service_type: 'weekly', url: 'http://127.0.0.1:19101/#/weekly'}, {id: 'dam', name: '测试门店甲 DAM', description: '素材', service_type: 'dam', url: 'http://127.0.0.1:19103/?brand=sample-one'}]},
  {code: 'sample-two', name: '测试门店乙', applications: [{id: 'dam', name: '测试门店乙 DAM', description: '素材', service_type: 'dam', url: 'http://127.0.0.1:19103/?brand=sample-two'}]},
  {code: 'sample-three', name: '测试门店丙', applications: [{id: 'daily-report', name: '测试门店丙日报', description: '官方旗舰店日报采集、校验与制作。', service_type: 'daily', url: 'https://example.invalid/synthetic-daily'}]},
  {code: 'sample-four', name: '测试门店丁', applications: []},
];

it('展示品牌对应功能并使用独立标签页，不在品牌间混用入口', () => {
  function Demo() { const [brand, setBrand] = React.useState('sample-one'); return <BrandProjects brands={brands} selected={brand} onSelect={setBrand} />; }
  render(<Demo />);
  expect(screen.getByText('周报服务')).toBeTruthy();
  expect(screen.getByText('素材服务')).toBeTruthy();
  expect(screen.getAllByRole('img', {name: '测试门店甲 Logo'})).toHaveLength(2);
  expect(screen.getByRole('link', {name: /测试门店甲周报/}).getAttribute('href')).toContain('#/weekly');
  fireEvent.click(screen.getByRole('button', {name: '选择品牌：测试门店乙'}));
  expect(screen.queryByRole('link', {name: /测试门店甲周报/})).toBeNull();
  const link = screen.getByRole('link', {name: /测试门店乙 DAM/});
  expect(link.getAttribute('href')).toContain('brand=sample-two');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toContain('noopener');
  expect(screen.getByRole('img', {name: '测试门店乙 Logo'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: '选择品牌：测试门店丙'}));
  const daily = screen.getByRole('link', {name: /测试门店丙日报/});
  expect(daily.getAttribute('href')).toBe('https://example.invalid/synthetic-daily');
  expect(daily.getAttribute('target')).toBe('_blank');
  expect(daily.getAttribute('rel')).toContain('noopener');
  expect(screen.getByText('日报服务')).toBeTruthy();
  expect(screen.getByRole('img', {name: '测试门店丙 Logo'})).toBeTruthy();
  expect(screen.queryByRole('link', {name: /测试门店甲周报/})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: '选择品牌：测试门店丁'}));
  expect(screen.getByText('该品牌项目正在建设中，敬请期待')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});
