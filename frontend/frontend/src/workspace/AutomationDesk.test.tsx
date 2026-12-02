import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import AutomationDesk from './AutomationDesk';

afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const dueAt='2035-01-01T00:00:00Z';
const row={id:'plan',sku:'A',dueAt,batchId:'batch'};
const template={id:'template',name:'两款素材',skus:['A','B'],shared:false};
const desk=(section:string,filter='全部')=><MemoryRouter><AutomationDesk section={section} filter={filter}/></MemoryRouter>;

it('loads a template and submits both SKUs with the requested approval gate', async()=>{
  const writes:Record<string,unknown>[]=[];
  vi.stubGlobal('fetch',async (_path:string,init:RequestInit)=>{
    if(init.method==='POST')writes.push(JSON.parse(String(init.body)));
    return Response.json({plans:[],templates:[template]});
  });
  render(desk('templates'));
  fireEvent.click(await screen.findByText('使用模板'));
  expect((screen.getByLabelText(/货号/) as HTMLTextAreaElement).value).toBe('A\nB');
  fireEvent.change(screen.getByLabelText('执行方式'),{target:{value:'now'}});
  fireEvent.click(screen.getByLabelText('执行前由我确认'));
  fireEvent.click(screen.getByText('确认安排'));await screen.findByText('已保存');
  expect(writes).toMatchObject([{operation:'schedule',skus:['A','B'],requiresApproval:true,requestId:expect.any(String)}]);
});

it('confirms an existing plan and reads the result returned for the same plan',async()=>{
  let approved=false;
  vi.stubGlobal('fetch',async (_path:string,init:RequestInit)=>{
    if(init.method==='POST'){expect(JSON.parse(String(init.body))).toEqual({operation:'approve',id:'plan'});approved=true;}
    return Response.json({templates:[],plans:[{...row,status:approved?'SUCCEEDED':'AWAITING_APPROVAL',result:approved?{count:2}:null}]});
  });
  render(desk('plans'));
  fireEvent.click(await screen.findByText('确认执行'));await screen.findByText('匹配素材 2 份');
  expect(screen.queryByText('确认执行')).toBeNull();
});

it('filters mixed batch results by final state in history',async()=>{
  const plans=['FAILED','SUCCEEDED','SCHEDULED'].map((status,i)=>({...row,id:String(i),sku:'SKU'+i,status}));
  vi.stubGlobal('fetch',async()=>Response.json({plans,templates:[]}));
  const ui=render(desk('history'));
  await screen.findByText(/SKU0/);expect(screen.getByText(/SKU1/)).toBeTruthy();expect(screen.queryByText(/SKU2/)).toBeNull();
  ui.rerender(desk('history','失败'));
  expect(screen.getByText(/SKU0/)).toBeTruthy();expect(screen.queryByText(/SKU1/)).toBeNull();expect(screen.getByText('所属批次 batch')).toBeTruthy();
});

it('clears a previously readable plan when approval is denied',async()=>{
  vi.stubGlobal('fetch',async (_path:string,init:RequestInit)=>init.method==='POST'?
    Response.json({detail:'当前授权已失效'},{status:403}):Response.json({templates:[],plans:[{...row,status:'AWAITING_APPROVAL'}]}));
  render(desk('plans'));fireEvent.click(await screen.findByText('确认执行'));await screen.findByText('当前授权已失效');
  expect(screen.queryByText('任务编号 plan')).toBeNull();expect(screen.queryByText('确认执行')).toBeNull();
});
