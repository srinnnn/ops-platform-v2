// @vitest-environment jsdom
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const calls=vi.hoisted(()=>({native:vi.fn(),capture:vi.fn()}));
vi.mock('./protocol',async importOriginal=>{
  const original=await importOriginal<typeof import('./protocol')>();
  return {...original,native:calls.native,captureCurrent:calls.capture};
});

const digest='d23503c1c74ca06896f91e306cacad47bcb7ab1ba203d7f7f74e4755df4c748e';
const candidates=['1122506','1122511'].map((code,index)=>({
  candidate_id:`candidate-${index}`,code,name_hint:code,suggested_name:'Gift '+code,suggested_specification:'CN 2026',suggested_price_minor:index?44500:29000,
  relation:'same_row',reasons:[],regions:[{document_sha256:digest,page:14,bbox:[0,0,1,1],text:`${code} | ${index?'445':'290'}元`,method:'text'}]
}));

function input(element:HTMLInputElement,value:string){
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set?.call(element,value);
  element.dispatchEvent(new Event('input',{bubbles:true}));
  element.dispatchEvent(new Event('change',{bubbles:true}));
}
function click(element:Element){element.dispatchEvent(new MouseEvent('click',{bubbles:true}));}
function checkbox(labelText:string){
  const label=[...document.querySelectorAll('label')].find(x=>x.textContent?.includes(labelText));
  const element=label?.querySelector('input[type=checkbox]') as HTMLInputElement|undefined;
  if(!element)throw new Error(`missing checkbox: ${labelText}`);
  return element;
}
function byText(text:string){
  const element=[...document.querySelectorAll('button')].find(x=>x.textContent?.includes(text));
  if(!element)throw new Error(`missing button: ${text}`);
  return element;
}
async function flush(){await act(async()=>{await Promise.resolve();await Promise.resolve();});}

beforeEach(()=>{
  vi.resetModules();
  (globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
  document.body.innerHTML='<div id="root"></div>';
  vi.stubGlobal('chrome',{runtime:{sendMessage:vi.fn().mockResolvedValue({ok:true,result:{persisted:true}})}});
  calls.native.mockReset();
  calls.capture.mockReset();
  calls.capture.mockResolvedValue({channel:'mini_program',shop_id:'118',product_id:'3872337',stage:'live',
    page_url:'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary',adapter_version:'readonly-0.2.1',
    platform_revision:null,complete:true,page_supported:true,declared_sku_count:1,limitations:[],
    skus:[{sku_id:'4321571',sku_code:'1122506',specification:'CN 2026 小号礼盒',price_minor:29000}]});
  let work={work_id:'a'.repeat(32),revision:0,updated_at:1,data:{} as Record<string,unknown>,persisted:true};
  calls.native.mockImplementation(async(op:string,payload?:Record<string,unknown>)=>{
    switch(op){
      case 'work_load':return work;
      case 'work_save':work={...work,revision:work.revision+1,data:payload!.data as Record<string,unknown>};return work;
      case 'health':return {version:'0.3.0',actor:'tester',storage:'local',audit:{valid:true,event_count:1,tip_hash:'0'.repeat(64)}};
      case 'queue_event':return {persisted:true};
      case 'pdf_begin':return {import_id:'import-1'};
      case 'pdf_chunk':return {received:true};
      case 'pdf_finish':return {document_sha256:digest,pages:16,candidate_count:2};
      case 'pdf_select_pages':return {selected_pages:[14],candidates};
      case 'pdf_candidates':return {document_sha256:digest,page:14,page_count:16,
        review:{reasons:['IMAGE_CONTENT_REQUIRES_VISUAL_REVIEW']},warnings:[],candidates};
      case 'pdf_page':return {base64:''};
      case 'pdf_markdown':return {markdown:'| 1122506 | 290元 |'};
      case 'confirm_standard':return {standard_id:'standard-1',content_hash:'a'.repeat(64)};
      case 'confirm_binding':return {binding_id:'binding-1'};
      case 'preflight':return {run_id:'run-1',verification:{status:'PASS',expected_count:1,captured_count:1,
        matched_count:1,findings:[]},allow_submit:false,decision_reason:'READ_ONLY'};
      case 'get_coverage':return {standard_id:'standard-1',rows:[{code:'1122506',price_minor:29000,
        channels:{mini_program:{status:'PASS',run_id:'run-1'}}}],independent_platform_proof:false};
      case 'export_run':return {path:'C:/audit/export.json',sha256:'b'.repeat(64),bytes:1024};
      default:throw new Error(`unexpected native op ${op} ${JSON.stringify(payload)}`);
    }
  });
});

describe('PDF page based review',()=>{
  it('restores an unfinished batch and manual input after the panel is recreated',async()=>{
    const {App}=await import('./panel');let root=createRoot(document.getElementById('root')!);
    try{
      await act(async()=>root.render(<App/>));await flush();
      await act(async()=>input(document.querySelector('input[placeholder^="本期批次编号"]') as HTMLInputElement,'TEST-resume'));
      await flush();
      await (await import('./work_state')).flushWork();
      await act(async()=>root.unmount());
      // A fresh JavaScript context must load from the native store, not module memory.
      vi.resetModules();
      const Reloaded=(await import('./panel')).App;root=createRoot(document.getElementById('root')!);
      await act(async()=>root.render(<Reloaded/>));await flush();
      expect((document.querySelector('input[placeholder^="本期批次编号"]') as HTMLInputElement).value).toBe('TEST-resume');
      expect(document.body.textContent).toContain('已继续上次工作');
    }finally{await act(async()=>root.unmount());}
  });
  it('does not restore a historical single-item test as a full PDF page standard',async()=>{
    const original=calls.native.getMockImplementation();
    calls.native.mockImplementation(async(op:string,payload:Record<string,unknown>)=>op==='workspace'?{
      standard:{standard_id:'old-test',content_hash:'a'.repeat(64),content:{batch_id:'TEST-old',rows:[],
        excluded_codes:{'1122511':'TEST_SCOPE_EXCLUDED: historical single item'}},manifest:{selected_pages:{[digest]:[14]}}}
    }:original?.(op,payload));
    const {App}=await import('./panel');const root=createRoot(document.getElementById('root')!);
    try{
      await act(async()=>root.render(<App/>));await flush();await act(async()=>click(byText('恢复最近已确认标准')));await flush();
      expect(document.body.textContent).toContain('最近标准是旧版单品技术样例');
      expect(document.body.textContent).not.toContain('本期 1 款');
    }finally{await act(async()=>root.unmount());}
  });
  it('confirms all records on the selected page without opening individual records',async()=>{
    const {App}=await import('./panel');
    const root=createRoot(document.getElementById('root')!);
    try{
      await act(async()=>{root.render(<App/>);});await flush();
      expect(document.body.textContent).not.toContain('单品技术样例');
      expect(document.body.textContent).not.toContain('单商品核验');
      const fileInput=document.querySelector('input[type=file]') as HTMLInputElement;
      Object.defineProperty(fileInput,'files',{configurable:true,value:[new File([new Uint8Array([37])],'factsheet.pdf',{type:'application/pdf'})]});
      await act(async()=>{fileInput.dispatchEvent(new Event('change',{bubbles:true}));});await flush();
      await act(async()=>{input(document.querySelector('input[aria-label="上新页码"]') as HTMLInputElement,'14');});
      await act(async()=>{click(byText('确定页码'));});await flush();
      expect(document.body.textContent).toContain('PDF 第 14 页 · 2 款');
      expect((document.querySelector('input[aria-label="1122506 名称"]') as HTMLInputElement).value).toBe('Gift 1122506');
      await act(async()=>{click(byText('我已检查本页全部内容'));});
      await act(async()=>{click(byText('一键确认全部'));});await flush();
      expect(document.body.textContent).toContain('2/2 款已作出决定');
      expect(document.body.textContent).toContain('已批量确认 2 款');
      await act(async()=>{click(byText('确定页码'));});await flush();
      expect(document.body.textContent).toContain('已查看 1/1 个选中页');
      await act(async()=>{
        click(checkbox('我确认已选全本期上新商品涉及的款号页'));
        input(document.querySelector('input[placeholder^="本期批次编号"]') as HTMLInputElement,'TEST-PDF-PAGE-14');
      });
      await act(async()=>{click(byText('提交本人确认的标准版本'));});await flush();
      const submitted=calls.native.mock.calls.find(c=>c[0]==='confirm_standard')?.[1];
      expect(submitted.rows.map((r:{code:string})=>r.code)).toEqual(['1122506','1122511']);
      expect(submitted.rows.every((r:{channels:string[];confirmation_note:string})=>r.channels.length===2&&r.confirmation_note.includes('整表批量确认'))).toBe(true);
      expect(submitted.page_reviews[digest]).toEqual([14]);
      expect(submitted.excluded_codes).toEqual({});
      expect(document.body.textContent).toContain('本期 2 款');
      await act(async()=>{input(document.querySelector('input[aria-label="1122506 标准价"]') as HTMLInputElement,'291');});
      expect(document.body.textContent).toContain('1/2 款已作出决定');
      expect(document.body.textContent).not.toContain('本期 2 款');
      expect(calls.capture).not.toHaveBeenCalled();
    }finally{await act(async()=>root.unmount());}
  });
});
