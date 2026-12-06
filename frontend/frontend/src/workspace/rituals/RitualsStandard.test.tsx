import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import RitualsWorkspace from '../RitualsWorkspace';

vi.mock('../../api/http.js',async original=>({...await original<typeof import('../../api/http.js')>(),csrfValue:()=> 'fixture'}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

it.each([true,false])('binds server-selected fields to their task and standard before accepting raw prices (matching=%s)',async matching=>{
  const taskId='a'.repeat(32), standard='b'.repeat(64);
  const row={task_id:taskId,brand_id:'sample',application_id:'rituals-price-audit',employee_id:'operator',
    shop_id:'shop',standard_sha256:standard};
  const uploads:BodyInit[]=[];
  vi.stubGlobal('fetch',vi.fn(async(path:string,init:RequestInit)=>{
    if(path.includes('pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'示例店铺'}]});
    if(path.includes('/tasks?'))return Response.json({items:[row]});
    if(path.endsWith('/'+taskId))return Response.json(row);
    if(path.endsWith('/resume'))return Response.json({task_id:taskId,standard_sha256:standard,codes:['001234']});
    if(path.endsWith('/captures')&&init.body){
      uploads.push(init.body);
      if(uploads.length===1)return Response.json({format:'rituals-source-fields-v1',task_id:taskId,
        standard_sha256:matching?standard:'c'.repeat(64),fields:{mini_program:{rows:[]},wechat_shop:{details:[]}}});
      return Response.json({...row,result:{status:'PASS',rows:[]}});
    }
    throw Error('意外的请求');
  }));
  render(<RitualsWorkspace brandId="sample" employee="operator" actions={['view','execute','file.upload']} onDenied={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('button',{name:/查看任务/}));
  fireEvent.click(await screen.findByRole('button',{name:/恢复原任务/}));
  const input=await screen.findByLabelText(/双渠道采集文件/);
  const index=new File(['{}'],'目录.json'),prices=new File(['{}'],'原始价格.json');
  fireEvent.change(input,{target:{files:[index]}});
  fireEvent.click(screen.getByRole('button',{name:'上传采集文件'}));
  if(!matching){
    expect((await screen.findByRole('alert')).textContent).toContain('字段清单与当前采集任务不符');
    expect(screen.queryByRole('button',{name:'下载采集字段清单'})).toBeNull();
    return;
  }
  await screen.findByRole('button',{name:'下载采集字段清单'});
  const finish=screen.getByRole('button',{name:'提交资料并核价'}) as HTMLButtonElement;
  expect(finish.disabled).toBe(true);
  fireEvent.change(input,{target:{files:[prices]}});
  fireEvent.click(finish);
  expect(await screen.findByRole('heading',{name:/核价结果 · 一致/})).toBeTruthy();
  expect(uploads).toEqual([index,prices]);
});

it('submits the original PDF and operator decisions with the same key after a lost reply',async()=>{
  const digest='c'.repeat(64), task='a'.repeat(32), rowPin='b'.repeat(64);
  const calls:{key:string|null;form:FormData}[]=[];
  const pdf=new File(['%PDF-1.4 synthetic fixture'],'synthetic.pdf',{type:'application/pdf'});
  const region={document_sha256:digest,page:1,bbox:[0,0,1,1],text:'SAMPLE CNY 19.90',method:'text'};
  const candidate={candidate_id:'sample',code:'00981234',suggested_name:'Sample',suggested_specification:'100ml',
    suggested_price_minor:1990,reasons:[],regions:[region]};
  const fetched=vi.fn(async(path:string,init:RequestInit)=>{
    if(path.includes('pilot-shops?'))return Response.json({items:[{shop_id:'shop',label:'合成店铺'}]});
    if(path.includes('/tasks?'))return Response.json({items:[]});
    const url=new URL(path,'https://portal.invalid'), headers=new Headers(init.headers);
    expect(url.searchParams.get('brand_id')).toBe('sample');
    expect(url.searchParams.get('shop_id')).toBe('shop');
    expect(headers.get('X-CSRF-Token')).toBe('fixture');
    if(url.pathname.endsWith('inspection')){
      expect(init.body).toBe(pdf);expect(headers.get('Content-Type')).toBe('application/pdf');
      if(url.searchParams.has('page'))return Response.json({document_sha256:digest,page:1,base64:'iVBORw0KGgo=',markdown:region.text});
      return Response.json({approved:false,document_sha256:digest,page_count:1,selected_pages:[1],candidates:[candidate],
        page_reviews:[{page:1,reasons:[]}]});
    }
    if(url.pathname.endsWith('confirmation')){
      expect(headers.has('Content-Type')).toBe(false);
      calls.push({key:headers.get('Idempotency-Key'),form:init.body as FormData});
      if(calls.length===1)throw new TypeError('lost reply');
      return Response.json({approved:true,task:{task_id:task,codes:['00981234'],standard_sha256:rowPin,confirmation_sha256:digest}},{status:201});
    }
    throw new Error('unexpected call '+url.pathname);
  });
  vi.stubGlobal('fetch',fetched);
  render(<RitualsWorkspace brandId="sample" employee="operator" actions={['view','execute','file.upload']} onDenied={()=>{}}/>);
  fireEvent.change(await screen.findByLabelText('选择本期PDF'),{target:{files:[pdf]}});
  fireEvent.change(await screen.findByLabelText('上新页码'),{target:{value:'1'}});
  fireEvent.click(screen.getByRole('button',{name:'确定页码'}));
  await screen.findByAltText('品牌原文第1页');
  fireEvent.click(screen.getByRole('button',{name:'我已检查本页全部内容'}));
  await screen.findByText('第 1 页已记录人工检查');
  fireEvent.click(screen.getByRole('button',{name:/一键确认全部/}));
  await screen.findByText(/已批量确认 1 款/);
  fireEvent.click(screen.getByLabelText(/我确认已选全/));
  fireEvent.change(screen.getByPlaceholderText(/本期批次编号/),{target:{value:'sample-batch'}});
  const submit=screen.getByRole('button',{name:'提交本人确认的标准版本'});
  fireEvent.click(submit);
  await waitFor(()=>expect(calls).toHaveLength(1));
  await waitFor(()=>expect((submit as HTMLButtonElement).matches(':disabled')).toBe(false));
  fireEvent.click(submit);
  expect(await screen.findByRole('button',{name:'下载采集任务单'})).toBeTruthy();
  expect(calls).toHaveLength(2);
  expect(calls[0].key).toBeTruthy();expect(calls[0].key).toBe(calls[1].key);
  expect(calls[0].form.get('review')).toBe(calls[1].form.get('review'));
  expect((calls[0].form.get('files') as File).size).toBe(pdf.size);
  expect(JSON.parse(String(calls[0].form.get('review')))).toMatchObject({documents:[digest],
    scope_attested:{[digest]:true},page_reviews:{[digest]:[1]},rows:[{price_minor:1990,channels:['mini_program','wechat_shop'],source_regions:[region]}]});
});
