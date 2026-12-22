import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {prepareReviewTask,readReviewSubmission,BapeMappingRejected} from './reviewTaskSubmission';

const scope={employee_id:'test-owner',brand_id:'b3fcfcc319ba669fae2a92780cc62601',application_id:'p4-bape-price-verification',shop_id:'22'};
const file='b'.repeat(64);
const flow={taskName:'价格核验',plannedTime:null};
const task={...scope,task_id:'a'.repeat(32),standard_sha256:file,state:'PREPARED'};
const mapping=(row=2,code=1,price=7,sheet='WeChat',grain='PLU')=>({sha256:file,
  mapping:JSON.stringify({sheet,header_row:row,code_column:code,price_column:price,grain})});
const old=mapping(1,3,3,'WeChat','SKU');
const signal=()=>new AbortController().signal;
beforeEach(()=>{
  localStorage.clear();
  vi.stubGlobal('crypto',webcrypto);
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_:unknown,_o:unknown,fn:(lock:object)=>unknown)=>fn({})}});
});
afterEach(()=>{vi.unstubAllGlobals();localStorage.clear();});
async function reject(input=old,owner=scope){
  const failure=new BapeMappingRejected('表头或选列未通过核验');
  await expect(prepareReviewTask(owner,input,flow,async()=>{throw failure;},signal())).rejects.toBe(failure);
  return readReviewSubmission(owner)!;
}
it('旧版将第1行同一列用于编码及价格，纠正为第2行 PLU 和到手价后仅沿原键提交一次',async()=>{
  const original=await reject();
  const create=vi.fn(async()=>task);
  await prepareReviewTask(scope,mapping(),{...flow,taskName:'重选表头'},create,signal());
  expect(create).toHaveBeenCalledExactlyOnceWith(original.key);
  expect(readReviewSubmission(scope)).toMatchObject({key:original.key,task_id:task.task_id,name:{display_name:'重选表头'}});
});
it.each([[1,7,1],[1,7,7],[1,1,7],[1,0,undefined],[0,7,undefined]])('旧版编码 %s 目标价 %s 辅助 %s 在建单前必被拒绝时沿用原键',async(code,price,product_column)=>{
  const input=mapping(1,code,price,'WeChat','SKU');
  input.mapping=JSON.stringify({...JSON.parse(input.mapping),product_column});
  const original=await reject(input),create=vi.fn(async()=>task);
  await prepareReviewTask(scope,mapping(),flow,create,signal());
  expect(create).toHaveBeenCalledExactlyOnceWith(original.key);
});
it.each([
  ['其他文件',old,{...mapping(),sha256:'c'.repeat(64)}],
  ['其他工作表',old,mapping(2,1,7,'其他')],
  ['旧选列合法但结果不明',mapping(1,1,2),mapping()],
  ['仍选同一列',old,mapping(2,1,1)],
  ['缺少目标价',old,mapping(2,1,0)],
  ['新记录不完整',old,{sha256:file,mapping:'{'}],
] as const)('%s 时不替换原提交',async(_,previous,next)=>{
  const original=await reject(previous),create=vi.fn(async()=>task);
  await expect(prepareReviewTask(scope,next,flow,create,signal())).rejects.toThrow('已有原提交');
  expect(create).not.toHaveBeenCalled();
  expect(readReviewSubmission(scope)).toEqual(original);
});
it.each([{task_id:task.task_id},{attempted:true},{execution_id:'exec'},{notificationAttempted:true}])('已有任务或执行迹象 %j 时不得改写',async fields=>{
  const original=await reject(),create=vi.fn(async()=>task);
  localStorage.setItem(localStorage.key(0)!,JSON.stringify({...original,...fields}));
  await expect(prepareReviewTask(scope,mapping(),flow,create,signal())).rejects.toThrow('已有原提交');
  expect(create).not.toHaveBeenCalled();
  expect(readReviewSubmission(scope)).toEqual({...original,...fields});
});
it('其他品牌不应用 BAPE 的同列判定',async()=>{
  const brand={...scope,brand_id:'842552234f8c9496f6c55ba2359ae221',application_id:'p4-rapido-review'};
  const original=await reject(old,brand),create=vi.fn(async()=>task);
  await expect(prepareReviewTask(brand,mapping(),flow,create,signal())).rejects.toThrow('已有原提交');
  expect(create).not.toHaveBeenCalled();
  expect(readReviewSubmission(brand)).toEqual(original);
});
it('纠正后的创建结果不明时，不能再次更换目标价',async()=>{
  const original=await reject(),create=vi.fn(async()=>{throw Error('超时');});
  await expect(prepareReviewTask(scope,mapping(),flow,create,signal())).rejects.toThrow('超时');
  const pending=readReviewSubmission(scope);
  expect(pending?.key).toBe(original.key);
  await expect(prepareReviewTask(scope,mapping(2,1,8),flow,create,signal())).rejects.toThrow('已有原提交');
  expect(create).toHaveBeenCalledTimes(1);
  expect(readReviewSubmission(scope)).toEqual(pending);
});
