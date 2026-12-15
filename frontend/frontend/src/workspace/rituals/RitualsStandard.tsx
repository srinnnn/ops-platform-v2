import {useEffect, useMemo, useRef, useState} from 'react';
import {decimalFen, type Candidate, type PageCandidates, type Region, type ReviewRow} from './protocol';
import {prepareReview, type ReviewDecision} from './review_scope';
import {BulkReviewTable} from './bulk_review';
import './standard.css';
import {messageOf} from './task';

type PageReview = {page:number; reasons:string[]};
type DocumentInfo = {digest:string; pages:number; candidates:Candidate[]; reviews:PageReview[]; file:File};
type Props = {
  brand:string; shop:string; initialBatch?:string;
  request:(path:string,signal:AbortSignal,body:BodyInit,key?:string,method?:string,media?:string)=>Promise<any>;
  onTask:(value:any)=>void;
  onDenied:(error:unknown)=>void;
};
export default function RitualsStandard({brand,shop,request,onTask,onDenied,initialBatch}:Props) {
  const [documents,setDocuments]=useState<DocumentInfo[]>([]);
  const [pageRanges,setPageRanges]=useState<Record<string,string>>({});
  const [appliedRanges,setAppliedRanges]=useState<Record<string,string>>({});
  const [selectedPages,setSelectedPages]=useState<Record<string,number[]>>({});
  const [scopeAttested,setScopeAttested]=useState<Record<string,boolean>>({});
  const [reviewed,setReviewed]=useState<Record<string,number[]>>({});
  const [pageNotes,setPageNotes]=useState<Record<string,Record<number,string>>>({});
  const [manualPageNotes,setManualPageNotes]=useState<Record<string,Record<number,string>>>({});
  const [decisions,setDecisions]=useState<Record<string,ReviewDecision>>({});
  const [selected,setSelected]=useState<Candidate>(),[sourcePage,setSourcePage]=useState<PageCandidates>();
  const [preview,setPreview]=useState(''),[markdown,setMarkdown]=useState(''),[currentNote,setCurrentNote]=useState('');
  const [manualCode,setManualCode]=useState(''),[manualText,setManualText]=useState('');
  const [batch,setBatch]=useState(()=>initialBatch?.replace(/\s+/g,'-')||'Rituals-'+new Date().toLocaleDateString('sv-SE')),[name,setName]=useState(''),[spec,setSpec]=useState(''),[amount,setAmount]=useState('');
  const [mini,setMini]=useState(true),[wechat,setWechat]=useState(true),[excludeReason,setExcludeReason]=useState('');
  const [busy,setBusy]=useState(''),[notice,setNotice]=useState(''),[pageMessage,setPageMessage]=useState(''),[decisionMessage,setDecisionMessage]=useState('');
  const [standard,setStandard]=useState<string>();
  const active=useRef<AbortController|null>(null);
  const previous=useRef({review:'',key:''});
  useEffect(()=>()=>active.current?.abort(),[]);
  async function activity(label:string,action:()=>Promise<void>) {
    if(active.current)return;
    const control=new AbortController();
    active.current=control;
    setBusy(label);setNotice('');
    try {await action();}
    catch (e) {if(!control.signal.aborted){onDenied(e);setNotice(messageOf(e));}}
    finally {if(!control.signal.aborted){active.current=null;setBusy('');}}
  }
  async function send(path:string,body:BodyInit,query:Record<string,string>={},key?:string) {
    const control=active.current!;
    const scope=new URLSearchParams({brand_id:brand,shop_id:shop,...query});
    const result=await request('rituals/pdf-'+path+'?'+scope,control.signal,body,key,'POST',body instanceof FormData?'':'application/pdf');
    control.signal.throwIfAborted();
    return result;
  }
  async function importPdf(files:File[]) {
    await activity('导入 PDF',async()=>{
      if(documents.length+files.length>8 || files.some(file=>!file.size||!file.name.toLowerCase().endsWith('.pdf')) || documents.reduce((sum,doc)=>sum+doc.file.size,0)+files.reduce((sum,f)=>sum+f.size,0)>50*1024**2)
        throw new Error('每批最多 8 份 PDF，合计不超过 50 MiB。');
      const digests=new Set(documents.map(doc=>doc.digest));
      const duplicates:string[]=[];
      for(const file of files){
      setBusy('正在识别 '+file.name);
      const data=await send('inspection',file);
      if(data.approved!==false || !/^[a-f0-9]{64}$/.test(data.document_sha256) || !Array.isArray(data.page_reviews))
        throw new Error('文档解析回执不完整，请重新导入。');
      if(digests.has(data.document_sha256)){duplicates.push(file.name);continue;}
      digests.add(data.document_sha256);
      if(data.page_count===1)setPageRanges(old=>({...old,[data.document_sha256]:'1'}));
      setDocuments(old=>[...old,{digest:data.document_sha256,pages:data.page_count,candidates:[],reviews:data.page_reviews,file}]);setStandard(undefined);
      }
      if(duplicates.length)setNotice('已跳过重复文件 '+duplicates.join('、'));
    });
  }
  async function loadPage(doc:DocumentInfo,page:number) {
    const record=doc.reviews.find(review=>review.page===page);
    if(!record)throw new Error('所选页未包含在原文中。');
    const result=await send('inspection',doc.file,{page:String(page)});
    if(result.document_sha256!==doc.digest || result.page!==page || !result.base64)
      throw new Error('显示的页与已导入的原文不符。');
    setSourcePage({document_sha256:doc.digest,page,page_count:doc.pages,review:record,warnings:[],
      candidates:doc.candidates.filter(c=>c.regions[0].page===page)});
    setCurrentNote(manualPageNotes[doc.digest]?.[page]||'');setPreview('data:image/png;base64,'+result.base64);
    setMarkdown(result.markdown);setPageMessage('');
  }
  async function openPage(digest:string,page:number) {
    const doc=documents.find(d=>d.digest===digest);
    if(doc)await activity('查看原页',()=>loadPage(doc,page));
  }
  async function selectDocumentPages(doc:DocumentInfo) {
    await activity('确定上新页',async()=>{
      const range=pageRanges[doc.digest]?.trim();
      if(!range)throw new Error('请输入本期上新涉及的页码。');
      const result=await send('inspection',doc.file,{pages:range});
      if(result.document_sha256!==doc.digest || !Array.isArray(result.selected_pages) || !Array.isArray(result.candidates))
        throw new Error('所选页与原文不符。');
      const pages:number[]=result.selected_pages;
      setAppliedRanges(old=>({...old,[doc.digest]:range}));
      if(JSON.stringify(pages)===JSON.stringify(selectedPages[doc.digest])) {
        if(pages.length===1)await loadPage(doc,pages[0]);
        return;
      }
      const next={...doc,candidates:result.candidates};
      setDocuments(old=>old.map(item=>item.digest===doc.digest?next:item));
      setSelectedPages(old=>({...old,[doc.digest]:pages}));setScopeAttested(old=>({...old,[doc.digest]:false}));
      setReviewed(old=>({...old,[doc.digest]:[]}));setPageNotes(old=>({...old,[doc.digest]:{}}));
      setManualPageNotes(old=>({...old,[doc.digest]:{}}));setSelected(undefined);setSourcePage(undefined);
      setDecisions({});setStandard(undefined);setPageMessage('');setDecisionMessage('');
      if(pages.length)await loadPage(next,pages[0]);
    });
  }
  const codes=useMemo(()=>{
    const map=new Map<string,Candidate[]>();
    for(const document of documents) for(const candidate of document.candidates){
      const list=map.get(candidate.code)||[];list.push(candidate);map.set(candidate.code,list);
    }
    return map;
  },[documents]);
  const reviewedCount=documents.reduce((n,d)=>n+(reviewed[d.digest]?.length||0),0);
  const totalPages=documents.reduce((n,d)=>n+(selectedPages[d.digest]?.length||0),0);
  async function choose(candidate:Candidate){
    const prior=decisions[candidate.code];
    const saved=prior?.kind==='include'?prior.row:null;
    setSelected(candidate);setName(saved?.name||candidate.suggested_name||'');setSpec(saved?.specification||candidate.suggested_specification||'');
    setMini(saved?saved.channels.includes('mini_program'):true);
    setWechat(saved?saved.channels.includes('wechat_shop'):true);
    setDecisionMessage('');
    setAmount(saved?(saved.price_minor/100).toFixed(2):candidate.suggested_price_minor===null?'':(candidate.suggested_price_minor/100).toFixed(2));
    setExcludeReason('');
    const region=candidate.regions[0];
    await openPage(region.document_sha256,region.page);
  }
  async function addManual(){
    await activity('补入漏识别款号',async()=>{
    if(!sourcePage||!/^\d{6,12}$/.test(manualCode)||!manualText.trim()){
      throw new Error('请填写6至12位款号及亲自从原文看到的价格或说明');
    }
    const region:Region={document_sha256:sourcePage.document_sha256,page:sourcePage.page,
      bbox:[0,0,1,1],text:manualText.trim(),method:'manual'};
    const candidate:Candidate={candidate_id:crypto.randomUUID(),code:manualCode,name_hint:manualText.trim(),
      suggested_price_minor:null,relation:'manual_source_page',reasons:['MANUAL_ADDITION_REQUIRES_CONFIRMATION'],regions:[region]};
    setDocuments(old=>old.map(d=>d.digest===sourcePage.document_sha256?{...d,candidates:[...d.candidates,candidate]}:d));
    setStandard(undefined);setManualCode('');setManualText('');setNotice('已新增手工候选；仍需逐款确认价格');
    });
  }
  async function markPage(){
    await activity('检查原页',async()=>{
    if(!sourcePage)return;
    const textUnavailable=sourcePage.review.reasons.some(r=>['TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED','IMAGE_CONTENT_REQUIRES_VISUAL_REVIEW'].includes(r));
    if(textUnavailable&&!currentNote.trim()){
      const message='本页文字无法提取，请在上方记录人工核对结论后再确认';
      setPageMessage(message);throw new Error(message);
    }
    const scope='已对照本页全部商品和价格说明';
    const note=[`已查看第 ${sourcePage.page} 页原图及图片内容；${scope}`,currentNote.trim()].filter(Boolean).join('；');
    setReviewed(old=>({...old,[sourcePage.document_sha256]:[...new Set([...(old[sourcePage.document_sha256]||[]),sourcePage.page])].sort((a,b)=>a-b)}));
    setPageNotes(old=>({...old,[sourcePage.document_sha256]:{...(old[sourcePage.document_sha256]||{}),[sourcePage.page]:note}}));
    setManualPageNotes(old=>({...old,[sourcePage.document_sha256]:{...(old[sourcePage.document_sha256]||{}),[sourcePage.page]:currentNote.trim()}}));
    setPageMessage(`第 ${sourcePage.page} 页已记录原图检查，已查看 ${reviewed[sourcePage.document_sha256]?.includes(sourcePage.page)?reviewedCount:reviewedCount+1}/${totalPages} 页`);
    setNotice(`第 ${sourcePage.page} 页已记录人工检查`);
    });
  }
  async function decideInclude(){
    await activity('保存此行修改',async()=>{
    if(!selected) return;
    const fen=decimalFen(amount);
    if(fen===null||!name.trim()||!spec.trim()||(!mini&&!wechat)){
      const message='请逐项填写并核对名称、规格、准确价格和渠道';
      setDecisionMessage(message);throw new Error(message);
    }
    const channels:ReviewRow['channels']=[];if(mini)channels.push('mini_program');if(wechat)channels.push('wechat_shop');
    const row:ReviewRow={code:selected.code,name:name.trim(),specification:spec.trim(),price_minor:fen,
      currency:'CNY',price_field:'base_sale_price',channels,source_regions:selected.regions,confirmation_note:'本人对照原文逐项确认'};
    setDecisions(old=>({...old,[selected.code]:{kind:'include',row}}));setStandard(undefined);
    setDecisionMessage(`${selected.code} 已确认，尚未提交标准`);
    setNotice(`${selected.code} 已记录为待提交的本人确认`);
    });
  }
  function invalidateSelected(){
    if(!selected||!decisions[selected.code])return;
    setDecisions(old=>{const next={...old};delete next[selected.code];return next;});
    setStandard(undefined);
    setDecisionMessage(`${selected.code} 内容已更改，请重新确认此款`);
  }
  async function decideExclude(){
    await activity('排除本期',async()=>{
    if(!selected||!excludeReason.trim())throw new Error('排除本期范围时必须写明原因');
    setDecisions(old=>({...old,[selected.code]:{kind:'exclude',reason:excludeReason.trim()}}));
    setStandard(undefined);
    });
  }
  async function submitStandard(){
    await activity('确认标准',async()=>{
      if(!batch.trim()||/\s/.test(batch.trim())||batch.trim().length>160)throw new Error('请填写批次编号，不含空格且不超过 160 个字符。');
      if(documents.some(d=>pageRanges[d.digest]?.trim()!==appliedRanges[d.digest]))throw new Error('页码已修改，请先确定页码。');
      if(!documents.length||!totalPages||reviewedCount!==totalPages)
        throw new Error('必须先选定上新页并查看所有选中页');
      if(documents.some(d=>!scopeAttested[d.digest]))
        throw new Error('请逐份确认已选全本期上新商品涉及的页码');
      const {rows,excluded_codes}=prepareReview([...codes.keys()],decisions,batch.trim(),
        null);

      const review=JSON.stringify({batch_id:batch.trim(),documents:documents.map(d=>d.digest),
        selected_pages:selectedPages,scope_attested:scopeAttested,page_reviews:reviewed,page_notes:pageNotes,rows,excluded_codes});
      if(previous.current.review!==review)previous.current={review,key:crypto.randomUUID()};
      const form=new FormData();
      documents.forEach(d=>form.append('files',d.file,'source.pdf'));
      form.append('review',review);
      let reply;
      try{reply=await send('confirmation',form,{},previous.current.key);}
      catch(error){
        if(error instanceof TypeError||error instanceof DOMException||error instanceof SyntaxError)
          throw Error('标准提交结果待确认。请先核对最近任务，保留原内容可按原编号核实。');
        throw error;
      }
      if(reply.approved!==true || !/^[a-f0-9]{64}$/.test(reply.task?.confirmation_sha256))
        throw new Error('中台尚未确认本次标准。请重新提交同一份确认。');
      onTask(reply.task);setStandard(reply.task.task_id);
    });
  }
  return <div className="rituals-standard"><div className="rituals-panel">

    {notice&&<p className="alert" role="alert">{notice}</p>}{busy&&<p className="busy" role="status">{busy}…</p>}
    <fieldset disabled={!!busy||!!standard} className="rituals-form">
<section><h2>1 · 上传新品 PDF</h2>
      <label className="ra-upload"><strong>选择品牌最终版 PDF</strong><span>可多选，最多 8 份，合计不超过 50 MB</span>
        <input type="file" multiple accept="application/pdf,.pdf" aria-label="选择本期PDF" onChange={e=>{const files=Array.from(e.target.files??[]);if(files.length)void importPdf(files);e.target.value='';}}/></label>
      {documents.map(doc=><div key={doc.digest} className="doc"><strong>{doc.file.name}</strong> 共 {doc.pages} 页 · 已选 {selectedPages[doc.digest]?.length||0} 页 · {doc.candidates.length} 处候选款号
        <div className="row"><input aria-label="上新页码" placeholder="按 PDF 页序填写，例如 14-16,25" value={pageRanges[doc.digest]||''}
          onChange={e=>setPageRanges(old=>({...old,[doc.digest]:e.target.value}))}/><button onClick={()=>void selectDocumentPages(doc)}>确定页码</button></div>
        <div className="pages">{(selectedPages[doc.digest]||[]).map(page=><button key={page} className={reviewed[doc.digest]?.includes(page)?'done':'quiet'}
          onClick={()=>void openPage(doc.digest,page)}>{reviewed[doc.digest]?.includes(page)?'已核对 ':''}第 {page} 页</button>)}</div>
      </div>)}
      {sourcePage&&<div className="source"><h3>原文第 {sourcePage.page} 页 · {sourcePage.candidates.length} 处候选</h3>
        {preview&&<img src={preview} alt={`品牌原文第${sourcePage.page}页`}/>}<p>请核对商品、规格和新旧价格。{sourcePage.review.reasons.some(reason=>reason.startsWith('TEXT_UNAVAILABLE')||reason.startsWith('IMAGE_CONTENT'))?'此页有图片或无法识别的文字，请填写核对结论。':''}</p>
        <details><summary>查看识别文字</summary><pre className="markdown">{markdown}</pre></details>
        <input placeholder={sourcePage.review.reasons.includes('TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED')?'本页文字无法提取，请写下核对结论':'补充核对说明（可选）'} value={currentNote} onChange={e=>{setCurrentNote(e.target.value);setReviewed(old=>({...old,[sourcePage.document_sha256]:(old[sourcePage.document_sha256]||[]).filter(p=>p!==sourcePage.page)}));setStandard(undefined);}}/>
        <button onClick={markPage}>我已检查本页全部内容</button>
        {pageMessage&&<p className="inline-message" role="status">{pageMessage}</p>}
        <div className="row"><input placeholder="原文另有款号，手工填入" value={manualCode} onChange={e=>setManualCode(e.target.value)}/>
          <input placeholder="摘录原文内容或价格" value={manualText} onChange={e=>setManualText(e.target.value)}/>
          <button className="quiet" onClick={addManual}>补入漏识别款号</button></div></div>}
      {!!totalPages&&<p>已核对 {reviewedCount}/{totalPages} 页。请选全款号页、价格页和跨页说明，补录未识别的款号。</p>}</section>
    {totalPages>0&&<section><h2>2 · 确认价格与核验范围</h2>
      <p>{Object.keys(decisions).length}/{codes.size} 款已处理。请核对基础销售价，排除款号需填写原因。</p>
      <BulkReviewTable key={JSON.stringify(selectedPages)} candidates={codes} decisions={decisions} disabled={!!busy}
        onSource={c=>void choose(c)}
        onEdit={code=>{setDecisions(old=>{const next={...old};delete next[code];return next;});setStandard(undefined);}}
        onChannelsChange={()=>{setDecisions(old=>Object.fromEntries(Object.entries(old).filter(([,d])=>d.kind==='exclude')));setStandard(undefined);}}
        onConfirm={async rows=>{
          setDecisions(old=>({...old,...Object.fromEntries(rows.map(row=>[row.code,{kind:'include' as const,row}]))}));
          setStandard(undefined);setSelected(undefined);
        }}/>
      {selected&&<div className="editor"><h3>修正原文记录 {selected.code}</h3><p className="quote">原文：{selected.regions[0].text}</p>
        <p>{selected.reasons.includes('CONFLICTING_PRICE_SUGGESTIONS')?'同款出现多个价格，请核对原文。':'请确认基础销售价。'}</p>
        <input placeholder="完整商品名称" value={name} onChange={e=>{invalidateSelected();setName(e.target.value);}}/>
        <input placeholder="规格／版本，例如2026小号" value={spec} onChange={e=>{invalidateSelected();setSpec(e.target.value);}}/>
        <input placeholder="确认价格（元），例如290.00" value={amount} onChange={e=>{invalidateSelected();setAmount(e.target.value);}}/>
        <label><input type="checkbox" checked={mini} onChange={e=>{invalidateSelected();setMini(e.target.checked);}}/>小程序</label>
        <label><input type="checkbox" checked={wechat} onChange={e=>{invalidateSelected();setWechat(e.target.checked);}}/>微信小店</label>
        <button onClick={decideInclude}>保存此行修改</button>
        {decisionMessage&&<p className="inline-message" role="status">{decisionMessage}</p>}<hr/>
        <input placeholder="若本期不核，请写明排除原因" value={excludeReason} onChange={e=>setExcludeReason(e.target.value)}/>
        <button className="quiet" onClick={decideExclude}>排除本期</button></div>}
      {documents.map(doc=><label key={doc.digest} className="scope-confirm"><input type="checkbox" checked={!!scopeAttested[doc.digest]}
        onChange={e=>{setScopeAttested(old=>({...old,[doc.digest]:e.target.checked}));setStandard(undefined);}}/>
        我确认已选全本期上新商品涉及的款号页、价格页及跨页说明
        {documents.length>1?`（${doc.file.name}）`:''}</label>)}
      <div className="row"><label>本期批次编号 <input placeholder="本期批次编号" value={batch} onChange={e=>{setBatch(e.target.value);setStandard(undefined);}}/></label>
        <button disabled={!!busy||!documents.length} onClick={submitStandard}>提交本人确认的标准版本</button></div>
      {standard&&<p className="success" role="status">标准已确认，可在原任务中继续核价。</p>}
    </section>}</fieldset></div></div>;
}
