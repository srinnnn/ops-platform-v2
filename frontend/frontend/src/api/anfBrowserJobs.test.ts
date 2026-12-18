import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {browserRegistration, jobRequest, listJobs} from './anfBrowserJobs';
import {readBrowserReview} from './anfBrowserComparison';

const binding = {activity_id: 'P1', preparation_id: 'draft', preview_sha256: 'a'.repeat(64)};
const job = {...binding, brand: 'HCO', task_name: '示例', status: 'COMPLETED', stage: 'COMPLETED', read: 2, total: 2};
const activity = {id: 'P1', start: '2028-02-29 00:00:00', end: '2028-02-29 23:59:59',
  label: '示例', sharable: true, shareType: 'PRICE', kind: 1, all_products: false};
const peer = {...activity, id: 'P2', start: activity.end, end: '2028-03-01 00:00:00',
  same_label: true, shared_count: 1, rule_status: 'REVIEW_REQUIRED'};
const review = {activity, list_total: 12, elapsed_ms: 80, overlaps: [peer], label_validity: 'UNCONFIRMED'};
const match = {id: peer.id, start: activity.end, end: activity.end, codes: ['A']};
const duplicate_check = {pending_ids: ['P3'], matches: [match]};
const result = {...binding, label_status: 'NOT_CHECKED', official: false, total: 2,
  sheets: [{sheet_name: '工作表', status: 'MATCH', file_unique_count: 2, matched_count: 2,
    backend_unique_count: 2, backend_record_count: 2, missing_in_activity: [], extra_in_activity: []}]};
const signal = new AbortController().signal;
const fetchMock = vi.fn();
const probe={brand_id:'ac21743329a6a4f80f7be4438c19c5ef',task_id:'draft',execution_id:'run1'};
it('只把原任务明确的插件记录不存在判为未登记',async()=>{
  fetchMock.mockResolvedValueOnce(new Response('{"detail":"BROWSER_JOB_NOT_FOUND"}',{status:404}));
  await expect(browserRegistration(probe,signal)).resolves.toBe('missing');
  expect(fetchMock.mock.calls[0][1].headers.get('X-Anf-Preparation')).toBe(probe.task_id);
  for(const status of [404,403,500]){
    fetchMock.mockResolvedValueOnce(new Response('{}',{status}));
    await expect(browserRegistration(probe,signal)).rejects.toThrow();
  }
});
it.each([['RUNNING','READ'],['CANCELLED','CANCELLED'],['FAILED','FAILED']])(
  '插件已进入 %s 时，不依据旧的平台排队状态显示等待接单', async(status,stage)=>{
    reply({...job,execution_id:'run1',status,stage,read:0,total:0});
    await expect(browserRegistration(probe,signal)).resolves.toBe('unknown');
  });
it('登记必须匹配品牌、原任务及执行号',async()=>{
  const active={...job,execution_id:'run1',read:0,total:0,status:'QUEUED',stage:'QUEUED'};
  reply(active);
  await expect(browserRegistration(probe,signal)).resolves.toBe('registered');
  for(const mismatch of [{brand:'ANF'},{preparation_id:'another'},{execution_id:'run2'}]){
    reply({...active,...mismatch});
    await expect(browserRegistration(probe,signal)).rejects.toThrow();
  }
});
function reply(data: unknown) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(data)));
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock.mockReset());
  vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-ops-core-csrf=synthetic');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('读回完整复查证据并兼容仅核对商品的历史记录', async () => {
  reply({...job, result: {...result, review}});
  expect((await jobRequest('HCO', 'get', binding, signal)).result?.review).toEqual(review);
  reply({...job, result});
  expect((await jobRequest('HCO', 'get', binding, signal)).result).not.toHaveProperty('review');
});

it('读回同类活动的首尾同秒、完整交集和待核实编号，零共同商品不列入风险', async () => {
  const full = {...peer, id: 'P4', start: '2028-02-28 12:00:00', end: '2028-02-29 09:00:00',
    label: '其他力度', same_label: false, shared_count: 2, all_products: true};
  const checked = {...review, overlaps: [peer, {...peer, id: 'P5', shared_count: 0}, full],
    duplicate_check: {pending_ids: ['P3'], matches: [
      {id: full.id, start: activity.start, end: full.end, codes: ['A', 'B']}, match]}};
  for (const brand of ['ANF', 'HCO'] as const) {
    reply({...job, brand, result: {...result, review: checked}});
    expect((await jobRequest(brand, 'get', binding, signal)).result?.review).toEqual(checked);
  }
  const empty = {...review, overlaps: [], duplicate_check: {pending_ids: [], matches: []}};
  expect(readBrowserReview(empty, 'P1', 2)).toEqual(empty);
  const legacy = {...review, overlaps: [{...peer, kind: 6}]};
  expect(readBrowserReview(legacy, 'P1', 2)).toEqual(legacy);
});

it.each(['ANF', 'HCO'] as const)('%s 支持新版折扣和满减交叉、同类优惠及待核实，保留条件和阶段', async brand => {
  for (const [kind, other] of [[0,2], [2,0], [0,0], [2,2], [1,1]]) {
    const offer = (n: number) => n === 0 ? '满 600 元减 120 元' : n === 2 ? '满 2 件打 7.5 折' : undefined;
    const checked = {...review, checked_at: '2028-02-29 11:00:00', item_activity: true,
      activity: {...activity, kind, offer: offer(kind), phase: '生效中'},
      overlaps: [{...peer, kind: other, offer: offer(other), phase: '待生效'},
        {...peer, id: 'P4', kind, phase: '审核中', shared_count: 0}], duplicate_check};
    reply({...job, brand, result: {...result, review: checked}});
    expect((await jobRequest(brand, 'get', binding, signal)).result?.review).toEqual(checked);
  }
});

it('缺少核对时间沿用同类校验，不能把新版跨类型回执误作旧版，也不接收未知组合', () => {
  const checked = {...review, checked_at: '2028-02-29 11:00:00', item_activity: true, duplicate_check,
    activity: {...activity, kind: 0}, overlaps: [{...peer, kind: 2}]};
  expect(readBrowserReview(checked, 'P1', 2)).toEqual(checked);
  const other = {...checked, item_activity: false, overlaps: [{...peer, kind: 0}]};
  expect(readBrowserReview(other, 'P1', 2)).toEqual(other);
  for (const invalid of [
    ...[false, null, 'true', 1, undefined].map(item_activity => ({item_activity})),
    {duplicate_check: undefined}, {duplicate_check: null}, {duplicate_check: {...duplicate_check, matches: []}},
    ...[undefined, null, 123, '', '2028-02-29T11:00:00Z', '2028-02-30 11:00:00'].map(checked_at => ({checked_at})),
    ...[1, 3, 6].flatMap(kind => [{activity: {...activity, kind}}, {overlaps: [{...peer, kind}]}]),
    ...[...[1, null, '', '已终止'].map(phase => ({phase})),
      ...[null, 0, '', ' ', '满减\n', 'a\u0080', '价'.repeat(161)].map(offer => ({offer}))]
      .flatMap(fields => [{activity: {...checked.activity, ...fields}}, {overlaps: [{...checked.overlaps[0], ...fields}]}]),
  ]) expect(() => readBrowserReview({...checked, ...invalid}, 'P1', 2)).toThrow();
  for (const item_activity of [null, 'true', 1, undefined]) {
    expect(() => readBrowserReview({...other, item_activity}, 'P1', 2)).toThrow();
  }
  const max = {...checked.activity, offer: '价'.repeat(160)};
  expect(readBrowserReview({...checked, activity: max}, 'P1', 2).activity).toEqual(max);
});

it('新版可跨同店商品促销子类，排除两种运费、未知类别和不完整的范围证据', () => {
  const current = {...review, activity:{...activity,sub_type:'ITEM_ACTIVITY',kind:3}, item_activity:true,
    checked_at:activity.start, duplicate_check, overlaps:[{...peer,sub_type:'BINDING_ACTIVITY',kind:2}]};
  for (const sub_type of ['ITEM_ACTIVITY','BINDING_ACTIVITY','FULL_FREE_ACTIVITY','OPTIONALLY_ACTIVITY',
      'EXCHANGE_ACTIVITY','SINGLE_PRODUCT_ACTIVITY','LINEATION_ACTIVITY']) {
    const other = {...current,overlaps:[{...peer,kind:sub_type==='ITEM_ACTIVITY'?5:7,sub_type}]};
    expect(readBrowserReview(other,'P1',2)).toEqual(other);
    const reverse = {...current,activity:{...activity,sub_type},item_activity:sub_type==='ITEM_ACTIVITY'};
    expect(readBrowserReview(reverse,'P1',2)).toEqual(reverse);
  }
  for (const invalid of [
    {item_activity:false},{item_activity:undefined},{checked_at:undefined},{activity:{...activity,kind:2}},
    {overlaps:[peer]}, {activity:{...activity,sub_type:'BINDING_ACTIVITY'}},
    ...[{sub_type:'CARRIAGE_ACTIVITY'},{sub_type:'UNKNOWN'},{sub_type:null},{sub_type:'ITEM_ACTIVITY',kind:6},
      {sub_type:'ITEM_ACTIVITY',kind:7},{sub_type:'ITEM_ACTIVITY',kind:-1}].flatMap(delta=>
        [{overlaps:[{...peer,...delta}]},{activity:{...activity,...delta},item_activity:delta.sub_type==='ITEM_ACTIVITY'}]),
  ]) expect(()=>readBrowserReview({...current,...invalid},'P1',2)).toThrow();
});

it('促销时段只核已参加商品，允许同款跨时段，拒绝错配、漏报和重复编码', async () => {
  const first={value:'2/29-2/29',status:'MATCH',codes:['A']};
  const missing={value:'',status:'NOT_PROVIDED',codes:['B']};
  const period_check=[first,missing,{value:'稍后确认',status:'UNCONFIRMED',codes:['B']},
    {value:'2/28-2/29',status:'MISMATCH',codes:['A','B']}];
  reply({...job,result:{...result,review:{...review,period_check}}});
  expect((await jobRequest('HCO','get',binding,signal)).result?.review?.period_check).toEqual(period_check);
  for (const bad of [null,'',[],[null],[first],[first,missing,first],
    ...[{value:null},{value:''},{status:'NOT_PROVIDED'},{status:'PASS'},{codes:null},{codes:[]},
      {codes:['A','A']},{codes:['A B']},{codes:['#A']},{codes:['A','C']}].map(delta=>[{...first,...delta},missing])]) {
    reply({...job,result:{...result,review:{...review,period_check:bad}}});
    await expect(jobRequest('HCO','get',binding,signal)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  }
  const row={...result.sheets[0],status:'MISMATCH',matched_count:1,missing_in_activity:['X'],extra_in_activity:['B']};
  for (const code of ['X','B']) {
    reply({...job,result:{...result,sheets:[row],review:{...review,period_check:[{...first,codes:[code]}]}}});
    await expect(jobRequest('HCO','get',binding,signal)).rejects.toMatchObject({code:'INVALID_RESPONSE'});
  }
  const other={...row,sheet_name:'另一表',extra_in_activity:['A']};
  reply({...job,result:{...result,sheets:[row,other],review:{...review,period_check:[first,missing]}}});
  expect((await jobRequest('HCO','get',binding,signal)).result?.review?.period_check).toEqual([first,missing]);
  const empty={...row,matched_count:0,missing_in_activity:['X','Y'],extra_in_activity:['A','B']};
  reply({...job,result:{...result,sheets:[empty],review:{...review,period_check:[]}}});
  expect((await jobRequest('HCO','get',binding,signal)).result?.review?.period_check).toEqual([]);
});

it('拒绝同类核验回执中遗漏、错配、重复或跨类型的活动和共同商品', async () => {
  for (const invalid of [
    {duplicate_check: null}, {duplicate_check: {}}, {list_total: 2},
    {overlaps: [{...peer, kind: 2}]}, {overlaps: [{...peer, shared_count: 0}]},
    {overlaps: [peer, {...peer, id: 'P4'}]},
    {overlaps: [peer, {...peer, id: 'P4', shared_count: 2}], duplicate_check: {
      pending_ids: [], matches: [match, {...match, id: 'P4', codes: ['B', 'C']}]}},
    {overlaps: [{...peer, shared_count: 2}], duplicate_check: {
      pending_ids: [], matches: [{...match, codes: ['A', 'A']}]}},
    ...[null, 1, ['P1'], ['P2'], ['P3', 'P3'], ['P'], ['P 5'], [1]].map(pending_ids =>
      ({duplicate_check: {...duplicate_check, pending_ids}})),
    ...[null, [], [null], [match, match], ...[
      {id: 'P1'}, {id: 'P3'}, {start: activity.start}, {end: peer.end}, {codes: []},
      {codes: ['A', 'B']}, {codes: ['A B']}, {codes: ['#A']}, {codes: ['A'.repeat(129)]}, {codes: [1]},
    ].map(change => [{...match, ...change}])].map(matches => ({duplicate_check: {...duplicate_check, matches}})),
  ]) {
    reply({...job, result: {...result, review: {...review, duplicate_check, ...invalid}}});
    await expect(jobRequest('HCO', 'get', binding, signal)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  }
});

it('空标签不视为同标签，支持无同期活动及全商品交集', () => {
  const blank = {...activity, label: ''};
  const other = {...peer, label: '', same_label: false, all_products: true, shared_count: 2};
  expect(readBrowserReview({...review, activity: blank, overlaps: [other]}, 'P1', 2).overlaps).toEqual([other]);
  expect(readBrowserReview({...review, list_total: 1, overlaps: []}, 'P1', 2).overlaps).toEqual([]);
});

it('拒绝异常复查结论、数量、日期和活动绑定，保留商品结果契约', async () => {
  for (const invalid of [
    {review: null}, {official: true}, {label_status: 'CONFIRMED'},
    ...[{activity: {...activity, id: 'P2'}}, {activity: {...activity, kind: '1'}},
      {activity: {...activity, end: '2028-02-30 12:00:00'}}, {activity: {...activity, sharable: 0}},
      {activity: {...activity, shareType: ''}}, {activity: {...activity, label: null}},
      {list_total: 1}, {list_total: 2.5}, {elapsed_ms: -1}, {elapsed_ms: '0'},
      {label_validity: 'CONFIRMED'}, {overlaps: [peer, peer]}, {overlaps: null},
    ].map(change => ({review: {...review, ...change}})),
    ...[{shared_count: -1}, {shared_count: 0.5}, {shared_count: 3}, {all_products: true},
      {id: 'P1'}, {id: ''}, {start: '2028-03-01 00:00:00'}, {end: '2028-02-29 00:00:00'},
      {rule_status: 'OK'}, {same_label: false}, {same_label: 'true'}
    ].map(change => ({review: {...review, overlaps: [{...peer, ...change}]}})),
  ]) {
    reply({...job, result: {...result, ...invalid}});
    await expect(jobRequest('HCO', 'get', binding, signal)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  }
});

it('取消和恢复只提交原任务绑定，保留已取消进度，恢复后等待重新领取', async () => {
  const cancelled = {...job, status: 'CANCELLED', stage: 'CANCELLED', read: 1};
  const queued = {...job, status: 'QUEUED', stage: 'QUEUED', read: 0, total: 0};
  for (const [op, receipt] of [['cancel', cancelled], ['resume', queued]] as const) {
    reply(receipt);
    expect(await jobRequest('HCO', op, {...job, claim_id: 'ignored'}, signal)).toEqual(receipt);
    const [, options] = fetchMock.mock.calls.at(-1)!;
    expect(options.headers.get('X-Anf-Job')).toBe(op);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual(binding);
  }
  reply({jobs: [cancelled, queued]});
  expect(await listJobs('HCO', signal)).toEqual([cancelled, queued]);
});

it('错误任务、未确认回执和错配状态不可作为取消或恢复成功', async () => {
  for (const status of ['cancel', 'resume'] as const) {
    for (const invalid of [
      {status: 'FAILED', stage: 'FAILED'}, {status: 'RUNNING', stage: 'CANCELLED'},
      {status: 'CANCELLED', stage: 'CANCELLED', activity_id: 'P2'},
      {status: 'CANCELLED', stage: 'CANCELLED', result},
      {status: 'QUEUED', stage: 'QUEUED'}, {status: 'CANCELLED', stage: 'READ'}
    ]) {
      reply({...job, ...invalid});
      await expect(jobRequest('HCO', status, binding, signal)).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
    }
  }
});
