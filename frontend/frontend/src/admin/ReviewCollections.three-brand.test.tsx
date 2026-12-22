import {cleanup,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import ReviewCollections from './ReviewCollections';
import {coreRequest} from '../api/core';
import {readReviewCollections} from '../api/reviewCollections';
vi.mock('../api/core',async original=>({...await original<typeof import('../api/core')>(),coreRequest:vi.fn()}));
vi.mock('../api/reviewCollections',async original=>({...await original<typeof import('../api/reviewCollections')>(),readReviewCollections:vi.fn()}));
afterEach(()=>{cleanup();vi.clearAllMocks();});
const scopes=[['b3fcfcc319ba669fae2a92780cc62601','p4-bape-price-verification'],['842552234f8c9496f6c55ba2359ae221','p4-rapido-review'],['44fb5b8cf9f4700a8ca57bd06605377e','p4-columbia-review']];
it.each(scopes)('新三品牌消费各自summary，不套用AF读取schema：%s',async(brandId,application)=>{
  vi.mocked(coreRequest).mockImplementation(async path=>path.includes('/summary?')
    ?{source_state:'NO_DATA',total:0,outcomes:{PASS:0,FAIL:0,UNKNOWN:0},exception_count:0}
    :{source_state:'NO_DATA',items:[],next_cursor:null});
  render(<ReviewCollections actorId="admin" brandId={brandId} application={application} from="2026-12-09" to="2026-12-10"/>);
  await screen.findByText('当前范围没有复查任务。');
  expect(coreRequest).toHaveBeenCalledTimes(2);expect(readReviewCollections).not.toHaveBeenCalled();
  for(const [path] of vi.mocked(coreRequest).mock.calls){const query=new URL(path,'https://synthetic.invalid').searchParams;expect(query.get('brand_id')).toBe(brandId);expect(query.get('application_id')).toBe(application);}
});
it('错误品牌应用组合不会触发新三或AF读取',()=>{
  render(<ReviewCollections actorId="admin" brandId={scopes[0][0]} application={scopes[1][1]} from="2026-12-09" to="2026-12-10"/>);
  expect(coreRequest).not.toHaveBeenCalled();expect(readReviewCollections).not.toHaveBeenCalled();
});
