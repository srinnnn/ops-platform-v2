// Synthetic fixtures only; no imported business records.
export const dashboardFixture = () => ({
  revision: 1, updated_at: '2026-10-15T04:00:00Z', updated_by: 'tester', can_edit: true,
  document: {
    title: '测试运营看板', period_label: '月度耗时基线', source_name: 'synthetic.xlsx', imported_at: '', import_notes: [],
    brands: [{ id: 'b1', name: '合成品牌', archived: false }],
    work_items: [{ id: 'w1', name: '合成工作项', category: 'P1', hc: .5, status: '进行中', start_date: '2026-10-01', end_date: null, progress: .5, owner: '', developed_brands: null, notes: '', archived: false }],
    allocations: [{ id: 'a1', brand_id: 'b1', work_item_id: 'w1', hours: 12.5, archived: false }],
  },
  summary: {
    brand_count: 1, scheduled_count: 1, monthly_hours: 12.5, completed_count: 0, in_progress_count: 1, status_total: 1, hc_available: true, hc_note: '工作项 HC 汇总',
    brands: [{ id: 'b1', name: '合成品牌', hours: 12.5, categories: { P1: 12.5, P2: 0, P3: 0, P4: 0, '定制化需求': 0 } }],
    work_items: [{ id: 'w1', name: '合成工作项', category: 'P1', hours: 12.5, status: '进行中', progress: .5, start_date: '2026-10-01', end_date: null, developed_brands: null }],
    categories: ['P1', 'P2', 'P3', 'P4', '定制化需求'].map(name => ({ name, hours: name === 'P1' ? 12.5 : 0, hc: name === 'P1' ? .5 : null, hc_missing: 0 })),
    statuses: [{ name: '进行中', count: 1 }],
  },
});
