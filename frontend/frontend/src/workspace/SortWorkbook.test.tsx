import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SortWorkbook } from './SortWorkbook';

const digest = 'a'.repeat(64);
const brand = 'e4df136a99874a164cf5910e8f8921c9';
const source = {
  brand_id: brand, application_id: 'p3-anf-hco-new-product-sort', writes_performed: 0,
  source: 'SUPPLIED_WORKBOOK', source_sha256: digest, sheets: ['商品'], sheet_name: '商品',
  headers: [{index: 1, letter: 'A', label: '商品编号'}], available_dates: ['2026-11-30'],
};
vi.mock('../api/http.js', async original => ({
  ...await original<typeof import('../api/http.js')>(), csrfValue: () => 'fixture',
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function selectFile() {
  const file = new File(['synthetic workbook'], '新品.xlsx');
  fireEvent.change(screen.getByLabelText(/上新清单/), {target: {files: [file]}});
  return file;
}

it('keeps the original workbook and uses the central preview without starting collection for a reader', async () => {
  const uploads: FormData[] = [];
  const history = vi.fn(() => Response.json({items: []}));
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if (path.includes('/p3-sort-collections/')) return history();
    if (!path.endsWith('anf-hco-sort-source')) throw Error('意外的请求');
    uploads.push(init.body as FormData);
    if (uploads.length === 1) return Response.json({...source, status: 'DATE_REQUIRED', columns: {sheet_name: '商品', code: 1}});
    return Response.json({...source, collection_task_id: 'c'.repeat(64), status: 'PREVIEW_READY',
      evidence_origin: 'CORE_EMPLOYEE_COLLECTION', groups: [{category: '上装', before_order: ['C','A'], proposed_order: ['A','C']}]});
  }));
  render(<SortWorkbook brandId={brand} canCollect={false} onDenied={vi.fn()}/>);
  const file = selectFile();
  const read = await screen.findByRole('button', {name: '读取已有结果'});
  expect(screen.queryByRole('button', {name: '采集并预览'})).toBeNull();
  fireEvent.click(read);
  expect(await screen.findByText(/建议顺序.*A → C/)).toBeTruthy();
  expect(uploads).toHaveLength(2);
  expect((uploads[0].get('file') as File).name).toBe(file.name);
  expect(JSON.parse(String(uploads[1].get('options')))).toMatchObject({collection_action: 'read', source_sha256: digest});
  await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
});

it('rejects another brand’s inspection before exposing its dates or collection action', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path.includes('/p3-sort-collections/')
    ? {items: []} : {...source, brand_id: 'different-brand', status: 'DATE_REQUIRED'})));
  render(<SortWorkbook brandId={brand} canCollect={true} onDenied={vi.fn()}/>);
  selectFile();
  expect((await screen.findByRole('alert')).textContent).toContain('与当前品牌或原表不一致');
  expect(screen.queryByRole('button', {name: '采集并预览'})).toBeNull();
});

it('submits the selected sheet and columns to the central service before requesting a collection', async () => {
  const choices: Record<string, unknown>[] = [];
  const onCollect = vi.fn();
  document.documentElement.dataset.opsP3SortCollector = '1';
  window.addEventListener('ops-p3-sort-collect', onCollect);
  try {
    vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
      if (path.includes('/p3-sort-collections/')) return Response.json({items: []});
      if (!path.endsWith('anf-hco-sort-source')) throw Error('意外的请求');
      const options = JSON.parse(String((init.body as FormData).get('options')));
      choices.push(options);
      if (options.collection_action) return Response.json({...source, status: 'COLLECTION_REQUIRED', collection_task_id: 'c'.repeat(64)});
      if (options.columns) return Response.json({...source, status: 'DATE_REQUIRED', columns: options.columns});
      return Response.json({...source, status: 'MAPPING_REQUIRED', available_dates: [], headers: [
        {index: 0, letter: 'A', label: '品牌名'}, {index: 1, letter: 'B', label: '编号'},
        {index: 2, letter: 'C', label: '分类'}, {index: 3, letter: 'D', label: '日期'},
      ]});
    }));
    render(<SortWorkbook brandId={brand} canCollect={true} onDenied={vi.fn()}/>);
    selectFile();
    await screen.findByRole('button', {name: '确认映射'});
    ['品牌','商品编号','辅助分类','上架日期'].forEach((label, i) => {
      fireEvent.change(screen.getByRole('combobox', {name: label}), {target: {value: String(i)}});
    });
    fireEvent.click(screen.getByRole('button', {name: '确认映射'}));
    fireEvent.click(await screen.findByRole('button', {name: '采集并预览'}));
    await waitFor(() => expect(onCollect).toHaveBeenCalledTimes(1));
    const columns = {sheet_name: '商品', brand: 0, code: 1, category: 2, listing_date: 3};
    expect(choices[1]).toMatchObject({columns, source_sha256: digest});
    expect(choices[2]).toMatchObject({columns, collection_action: 'start', listing_date: '2026-11-30'});
    expect(onCollect.mock.calls[0][0].detail).toEqual({brand_id: brand, task_id: 'c'.repeat(64)});
  } finally {
    window.removeEventListener('ops-p3-sort-collect', onCollect);
    delete document.documentElement.dataset.opsP3SortCollector;
  }
});

it.each(['receipts', 'legacy'])('reads %s image grades against the same saved collection and workbook', async (format) => {
  const task = 'c'.repeat(64);
  const workbook = { ...source, status: 'DATE_REQUIRED', columns: {sheet_name: '商品', code: 1} };
  const imageSHA = 'd'.repeat(64);
  const record = {code: 'A', source_row: 2, image_sha256: imageSHA, receipt: {image_sha256:imageSHA, verdict:{grade:'MODEL'}}};
  const legacy = {source_sha256:digest,listing_date:source.available_dates[0],images:[{
    ...record,brand:'ANF',status:'COMPLETE',needs_review:false,decision_source:'MODEL',
    image_id:'selected',candidates:[{image_id:'selected',sha256:imageSHA}],
  }]};
  const records = [record];
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if (path.includes('/p3-sort-collections/')) return Response.json({items: []});
    const options = JSON.parse(String((init.body as FormData).get('options')));
    requests.push(options);
    if (!options.collection_action) return Response.json(workbook);
    const ready = options.image_reviews?.length === 1;
    return Response.json({...source, status: ready ? 'PREVIEW_READY' : 'NEEDS_INPUT',
      collection_task_id: task, evidence_origin: 'CORE_EMPLOYEE_COLLECTION',
      groups: [{category: '上装', before_order: ['C','A'], proposed_order: ready ? ['A','C'] : null}],
      issues: ready ? [] : [{category: '上装', reason: 'IMAGE_GRADE_UNCONFIRMED', codes: ['A']}],
    });
  }));
  render(<SortWorkbook brandId={brand} canCollect={false} onDenied={vi.fn()}/>);
  selectFile();
  const read = await screen.findByRole('button', {name: '读取已有结果'});
  fireEvent.click(read);
  expect(await screen.findByText(/缺少已确认的商品图片分级/)).toBeTruthy();
  function setReceipt(payload:unknown) {
    const receipt = new File(['fixture'], '分级回执.json', {type: 'application/json'});
    Object.defineProperty(receipt, 'text', {value: async () => JSON.stringify(payload)});
    fireEvent.change(screen.getByLabelText(/图片分级回执/), {target: {files: [receipt]}});
  }
  if (format === 'legacy') {
    setReceipt({...legacy,source_sha256:'e'.repeat(64)});
    fireEvent.click(read);
    expect((await screen.findByRole('alert')).textContent).toContain('当前原表或上架日期不符');
    expect(requests).toHaveLength(2);
  }
  setReceipt(format==='legacy'?legacy:{image_reviews:records});
  fireEvent.click(read);
  expect(await screen.findByText(/建议顺序.*A → C/)).toBeTruthy();
  expect(requests[2]).toMatchObject({collection_action: 'read', source_sha256: digest, image_reviews:records});
  expect(requests.some(options=>options.collection_action==='start')).toBe(false);
  if (format === 'legacy') {
    setReceipt({...legacy,source_sha256:'f'.repeat(64)});
    expect(screen.queryByText(/建议顺序.*A → C/)).toBeNull();
    fireEvent.click(read);
    expect((await screen.findByRole('alert')).textContent).toContain('当前原表或上架日期不符');
    expect(screen.queryByText(/建议顺序.*A → C/)).toBeNull();
    expect(requests).toHaveLength(3);
  }
});
