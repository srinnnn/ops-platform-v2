import React, {useEffect, useMemo, useRef, useState} from 'react';
import {decimalFen, native, setAuditContext, type Candidate, type PageCandidates, type Region, type ReviewRow} from './protocol';
import {auditEvent,auditChange,audited,flushAudit,retryAudit,watchAudit} from './audit';
import {prepareReview, type ReviewDecision} from './review_scope';
import {BatchPanel, type BatchStandard, type BatchDraft} from './batch_panel';
import {BulkReviewTable, type BulkDraft} from './bulk_review';
import {AuditPanel} from './audit_panel';
import {loadWork,stageWork,watchWork,retryWork,newWork,flushWork,type WorkRecord} from './work_state';

type DocumentInfo = {digest: string; pages: number; candidates: Candidate[]};
type Health = {version: string; actor: string; storage: 'local'; audit: {valid:boolean;event_count:number;tip_hash:string}};
type Standard = BatchStandard;

function useSaved<T>(initial:Record<string,unknown>,key:string,fallback:T|(()=>T)){
  return useState<T>(()=>initial[key]===undefined?(typeof fallback==='function'?(fallback as ()=>T)():fallback):initial[key] as T);
}
export function App(){
  const [work,setWork]=useState<WorkRecord>(),[failure,setFailure]=useState('');
  const load=()=>{setFailure('');void loadWork().then(setWork).catch(e=>setFailure(e instanceof Error?e.message:'工作进度读取失败'));};
  useEffect(load,[]);
  if(!work)return <main><header><h1>上新价格核验</h1></header><p role="status">{failure||'正在恢复本机工作进度…'}</p>{failure&&<button onClick={load}>重试读取进度</button>}</main>;
  return <WorkApp key={work.work_id} initial={work.data} work={work} onWork={setWork}/>;
}
function WorkApp({initial,work,onWork}:{initial:Record<string,unknown>;work:WorkRecord;onWork:(record:WorkRecord)=>void}) {
  const [health,setHealth]=useState<Health>();
  const [busy,setBusy]=useState(''); const [notice,setNotice]=useState('');
  const [activityError,setActivityError]=useState<{label:string;message:string}|null>(null);
  const [pageMessage,setPageMessage]=useState('');const [decisionMessage,setDecisionMessage]=useState('');
  const [documents,setDocuments]=useSaved<DocumentInfo[]>(initial,'documents',[]);
  const [pageRanges,setPageRanges]=useSaved<Record<string,string>>(initial,'pageRanges',{});
  const [selectedPages,setSelectedPages]=useSaved<Record<string,number[]>>(initial,'selectedPages',{});
  const [scopeAttested,setScopeAttested]=useSaved<Record<string,boolean>>(initial,'scopeAttested',{});
  const [reviewed,setReviewed]=useSaved<Record<string,number[]>>(initial,'reviewed',{});
  const [pageNotes,setPageNotes]=useSaved<Record<string,Record<number,string>>>(initial,'pageNotes',{});
  const [manualPageNotes,setManualPageNotes]=useSaved<Record<string,Record<number,string>>>(initial,'manualPageNotes',{});
  const [currentNote,setCurrentNote]=useSaved(initial,'currentNote','');
  const [manualCode,setManualCode]=useSaved(initial,'manualCode','');const [manualText,setManualText]=useSaved(initial,'manualText','');
  const [decisions,setDecisions]=useSaved<Record<string,ReviewDecision>>(initial,'decisions',{});
  const [selected,setSelected]=useSaved<Candidate|undefined>(initial,'selected',undefined);
  const [sourcePage,setSourcePage]=useSaved<PageCandidates|undefined>(initial,'sourcePage',undefined); const [preview,setPreview]=useState<string>();
  const [markdown,setMarkdown]=useState('');
  const [batch,setBatch]=useSaved(initial,'batch',''); const [name,setName]=useSaved(initial,'name',''); const [spec,setSpec]=useSaved(initial,'spec',''); const [amount,setAmount]=useSaved(initial,'amount','');
  const [mini,setMini]=useSaved(initial,'mini',true); const [wechat,setWechat]=useSaved(initial,'wechat',false); const [excludeReason,setExcludeReason]=useSaved(initial,'excludeReason','');
  const [standard,setStandard]=useSaved<Standard|undefined>(initial,'standard',undefined);
  const [progress,setProgress]=useState('');
  const [sessionId]=useSaved<string>(initial,'sessionId',()=>crypto.randomUUID());
  const [manager,setManager]=useSaved(initial,'manager',false);
  const [auditState,setAuditState]=useState({pending:0,failed:0,message:''});
  const started=useRef(false);
  const [bulkDraft,setBulkDraft]=useSaved<BulkDraft|undefined>(initial,'bulkDraft',undefined);
  const [batchDraft,setBatchDraft]=useSaved<BatchDraft|undefined>(initial,'batchDraft',undefined);
  const [workStatus,setWorkStatus]=useState({pending:false,error:''});
  useEffect(()=>watchWork(setWorkStatus),[]);
  useEffect(()=>{stageWork({schema_version:1,documents,pageRanges,selectedPages,scopeAttested,reviewed,pageNotes,
    manualPageNotes,currentNote,manualCode,manualText,decisions,selected,sourcePage,batch,name,spec,amount,
    mini,wechat,excludeReason,standard,sessionId,manager,bulkDraft,batchDraft});},
    [documents,pageRanges,selectedPages,scopeAttested,reviewed,pageNotes,manualPageNotes,currentNote,manualCode,
      manualText,decisions,selected,sourcePage,batch,name,spec,amount,mini,wechat,excludeReason,standard,sessionId,manager,bulkDraft,batchDraft]);
  useEffect(()=>{const page=initial.sourcePage as PageCandidates|undefined;if(!page)return;
    let alive=true;
    void Promise.all([native<{base64:string}>('pdf_page',{document_sha256:page.document_sha256,page:page.page}),
      native<{markdown:string}>('pdf_markdown',{document_sha256:page.document_sha256,page:page.page})])
      .then(([picture,draft])=>{if(alive){setPreview('data:image/png;base64,'+picture.base64);setMarkdown(draft.markdown);}})
      .catch(()=>{if(alive)setNotice('工作进度已恢复，但原页暂时无法显示，请重新查看原页。');});
    return ()=>{alive=false;};
  },[]);
  async function changeWork(target?:string){
    await activity(target?'恢复上一份工作':'新开一批',async()=>{await flushWork();onWork(await newWork(target));});
  }
  setAuditContext({work_id:work.work_id,session_id:sessionId,batch_id:batch||null,standard_id:standard?.standard_id||null,
    documents:documents.length?documents.map(d=>d.digest):[...new Set(standard?.rows.flatMap(r=>r.source_regions.map(s=>s.document_sha256))||[])],
    selected_pages:selectedPages,document_sha256:sourcePage?.document_sha256||null,page:sourcePage?.page||null});
  useEffect(()=>watchAudit(setAuditState),[]);

  function trackField(event:React.FormEvent<HTMLElement>){
    const input=event.target;
    if(!(input instanceof HTMLInputElement)||input.type==='file'||input.closest('.bulk-review'))return;
    const key=input.getAttribute('aria-label')||input.placeholder||input.closest('label')?.textContent?.trim()||input.type;
    const before=input.type==='checkbox'?!input.checked:input.defaultValue;
    const after=input.type==='checkbox'?input.checked:input.value;
    auditChange(`field.edit: ${key}`,before,after,{code:/^\d{6,12}/.exec(key)?.[0]||selected?.code||null});
  }

  function error(e: unknown) {setNotice(e instanceof Error ? e.message : '操作失败，请查看本地组件');}
  async function activity<T>(label:string, task:()=>Promise<T>):Promise<T|undefined> {
    setBusy(label); setNotice('');setActivityError(null);
    try {await flushAudit();await auditEvent('ui.requested',{action:label,phase:'requested'});return await task();} catch(e) {
      const message=e instanceof Error?e.message:'操作失败，请查看本地组件';
      setActivityError({label,message});error(e);
      await auditEvent('ui.failed',{action:label,phase:'failed',error:message}).catch(()=>{});
    } finally {setBusy('');}
  }
  async function refresh() {const h=await native<Health>('health');setHealth(h);}
  useEffect(()=>{refresh().catch(error);},[]);
  useEffect(()=>{
    if(!health?.audit.valid)return;
    if(!started.current){started.current=true;void retryAudit().then(()=>logEvent('session.started')).catch(error);}
    const timer=window.setInterval(()=>{void logEvent('client.health').then(()=>refresh()).catch(error);},30000);
    return ()=>window.clearInterval(timer);
  },[health?.audit.valid]);
  async function logEvent(event_type:string, object_ids:string[]=[], reason_codes:string[]=[]) {
    await auditEvent(event_type,{object_ids,reason_codes,versions:{extension:'0.6.0'}});
  }
  async function importPdf(file:File) {
    await activity('导入PDF',async()=>{
      if (file.type && file.type!=='application/pdf') throw new Error('请选择 PDF 文件');
      const start=await native<{import_id:string}>('pdf_begin',{size:file.size,filename:file.name});
      try {
        for(let offset=0;offset<file.size;offset+=180000){
          const data=new Uint8Array(await file.slice(offset,Math.min(offset+180000,file.size)).arrayBuffer());
          let binary=''; for(const n of data) binary+=String.fromCharCode(n);
          await native('pdf_chunk',{import_id:start.import_id,offset,base64:btoa(binary)});
          setProgress(`正在导入 ${Math.min(100,Math.round((offset+data.length)/file.size*100))}%`);
        }
        const done=await native<{document_sha256:string;pages:number;candidate_count:number}>('pdf_finish',{import_id:start.import_id});
        setDocuments(old=>old.some(x=>x.digest===done.document_sha256)?old:[...old,{digest:done.document_sha256,pages:done.pages,candidates:[]}]);
        setStandard(undefined);setProgress('');
      }catch(e){await native('pdf_cancel',{import_id:start.import_id}).catch(()=>{});throw e;}
    });
  }
  async function selectDocumentPages(doc:DocumentInfo){
    await activity('确定上新页',async()=>{
      const response=await native<{selected_pages:number[];candidates:Candidate[]}>('pdf_select_pages',
        {document_sha256:doc.digest,range:pageRanges[doc.digest]||''});
      const old=selectedPages[doc.digest]||[];
      if(old.length===response.selected_pages.length&&old.every((page,index)=>page===response.selected_pages[index])){
        setNotice('页码未变化，已保留此前的原页检查和逐款确认');
        if(response.selected_pages.length===1)await loadPage(doc.digest,response.selected_pages[0]);
        return;
      }
      setSelectedPages(old=>({...old,[doc.digest]:response.selected_pages}));
      setScopeAttested(old=>({...old,[doc.digest]:false}));
      setDocuments(old=>old.map(d=>d.digest===doc.digest?{...d,candidates:response.candidates}:d));
      setReviewed(old=>({...old,[doc.digest]:[]}));
      setDecisions({});setStandard(undefined);setBulkDraft(undefined);
      setSourcePage(undefined);setPreview(undefined);setMarkdown('');
      setPageMessage('');setDecisionMessage('');
      setNotice(`已选择 ${response.selected_pages.length} 页；未选择的页不参与本期标准，请确认页码完整`);
      if(response.selected_pages.length===1)await loadPage(doc.digest,response.selected_pages[0]);
    });
  }
  async function loadPage(digest:string,page:number){
      const [record,picture,draft]=await Promise.all([
        native<PageCandidates>('pdf_candidates',{document_sha256:digest,page}),
        native<{base64:string}>('pdf_page',{document_sha256:digest,page}),
        native<{markdown:string}>('pdf_markdown',{document_sha256:digest,page})]);
      setSourcePage(record);setCurrentNote(manualPageNotes[digest]?.[page]||'');
      setPreview('data:image/png;base64,'+picture.base64);setMarkdown(draft.markdown);
      setPageMessage('');
  }
  async function openPage(digest:string,page:number){
    await activity('查看原页',async()=>loadPage(digest,page));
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
    setWechat(saved?saved.channels.includes('wechat_shop'):false);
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
    await audited('candidate.add',async()=>{}, {before:null,after:candidate},{code:manualCode});
    setDocuments(old=>old.map(d=>d.digest===sourcePage.document_sha256?{...d,candidates:[...d.candidates,candidate]}:d));
    setManualCode('');setManualText('');setNotice('已新增手工候选；仍需逐款确认价格');
    });
  }
  async function markPage(){
    await activity('检查原页',async()=>{
    if(!sourcePage)return;
    const textUnavailable=sourcePage.review.reasons.includes('TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED');
    if(textUnavailable&&!currentNote.trim()){
      const message='本页文字无法提取，请在上方记录人工核对结论后再确认';
      setPageMessage(message);throw new Error(message);
    }
    const scope='已对照本页全部商品和价格说明';
    const note=[`已查看第 ${sourcePage.page} 页原图及图片内容；${scope}`,currentNote.trim()].filter(Boolean).join('；');
    await audited('page.confirm',async()=>{}, {before:pageNotes[sourcePage.document_sha256]?.[sourcePage.page]||null,after:note},
      {document_sha256:sourcePage.document_sha256,page:sourcePage.page});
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
    await audited('row.confirm',async()=>{}, {before:decisions[selected.code]||null,after:row},{code:selected.code});
    setDecisions(old=>({...old,[selected.code]:{kind:'include',row}}));setStandard(undefined);
    setDecisionMessage(`${selected.code} 已确认，尚未提交标准`);
    setNotice(`${selected.code} 已记录为待提交的本人确认`);
    });
  }
  function invalidateSelected(){
    if(!selected||!decisions[selected.code])return;
    auditChange('row.confirmation_revoked',decisions[selected.code],null,{code:selected.code});
    setDecisions(old=>{const next={...old};delete next[selected.code];return next;});
    setStandard(undefined);
    setDecisionMessage(`${selected.code} 内容已更改，请重新确认此款`);
  }
  async function decideExclude(){
    await activity('排除本期',async()=>{
    if(!selected||!excludeReason.trim())throw new Error('排除本期范围时必须写明原因');
    await audited('row.exclude',async()=>{}, {before:decisions[selected.code]||null,after:{kind:'exclude',reason:excludeReason.trim()}},{code:selected.code});
    setDecisions(old=>({...old,[selected.code]:{kind:'exclude',reason:excludeReason.trim()}}));
    setStandard(undefined);
    });
  }
  async function submitStandard(){
    await activity('确认标准',async()=>{
      if(!batch.trim())throw new Error('请填写本期批次编号');
      if(!documents.length||!totalPages||reviewedCount!==totalPages)
        throw new Error('必须先选定上新页并查看所有选中页');
      if(documents.some(d=>!scopeAttested[d.digest]))
        throw new Error('请逐份确认已选全本期上新商品涉及的页码');
      const {rows,excluded_codes}=prepareReview([...codes.keys()],decisions,batch.trim(),
        null);
      const response=await native<Standard>('confirm_standard',{batch_id:batch.trim(),
        documents:documents.map(d=>d.digest),selected_pages:selectedPages,scope_attested:scopeAttested,
        page_reviews:reviewed,page_notes:pageNotes,rows,excluded_codes});
      setStandard({...response,rows,page_scope:Object.values(selectedPages).map(p=>`PDF 第 ${p.join('、')} 页`).join(' / ')});setNotice('标准版本及选页范围已写入本机审计');
    });
  }
  async function restoreStandard(){
    const saved=await native<{standard:null|{standard_id:string;content_hash:string;content:{batch_id:string;rows:ReviewRow[];excluded_codes?:Record<string,string>};manifest:{selected_pages:Record<string,number[]>}}}>('workspace');
    if(!saved.standard)throw new Error('本机还没有已确认标准，请先导入并确认 PDF');
    const s=saved.standard;
    if(Object.values(s.content.excluded_codes||{}).some(reason=>reason.startsWith('TEST_SCOPE_EXCLUDED')))
      throw new Error('最近标准是旧版单品技术样例；请重新按 PDF 页确认全部记录');
    setStandard({standard_id:s.standard_id,content_hash:s.content_hash,rows:s.content.rows,
      page_scope:Object.values(s.manifest.selected_pages).map(p=>`PDF 第 ${p.join('、')} 页`).join(' / ')});
    setBatch(s.content.batch_id);
    setNotice('已恢复本机已确认标准；历史结果不作本次通过依据，请重新采集');
  }

  return <main onChangeCapture={manager?undefined:trackField}>
    <header><div className="brand">RITUALS <span>PRICE AUDIT</span></div><h1>上新价格核验</h1>
      <p>业务上架完成后 · 本机留痕只读核验 · 插件 0.6.0</p></header>
    <div className="work-status"><span role="status">{workStatus.error?'工作进度保存异常':workStatus.pending?'工作进度保存中…':'工作进度已保存'}</span>
      {workStatus.error&&<><p role="alert">{workStatus.error}</p><button onClick={()=>void retryWork().catch(error)}>重试保存进度</button></>}
      <button className="quiet" disabled={!!busy||!!bulkDraft?.processing||!!batchDraft?.inProgress||auditState.pending>0||!!workStatus.error} onClick={()=>void changeWork()}>新开一批</button>
      {work.previous&&<button className="quiet" disabled={!!busy||!!bulkDraft?.processing||!!batchDraft?.inProgress||auditState.pending>0||!!workStatus.error} onClick={()=>void changeWork(work.previous?.work_id)}>继续上一份工作（{work.previous.batch||'未命名'}）</button>}
    </div>
    {Object.keys(initial).length>0&&<p className="inline-message">已继续上次工作。已存核验只反映当次采集时点，需要核对最新价格时请重新读取。</p>}
    <div className="status"><span className={health?.audit.valid&&!auditState.failed?'ok':'warn'}>
      {!health?.audit.valid||auditState.failed?'审计异常':auditState.pending?'审计保存中…':'审计已保存'}</span>
      <button onClick={()=>void retryAudit().then(refresh).catch(error)}>重试审计写入</button>
      <button className="quiet" onClick={()=>void activity('切换审计调阅',async()=>{
        await audited(manager?'audit.leave':'audit.enter',async()=>{});setManager(!manager);
      })}>{manager?'返回业务核价':'审计调阅'}</button></div>
    {auditState.failed>0&&<p role="alert" className="alert">审计异常：{auditState.message}；未保存的操作不能算作已记录完成。</p>}
    {notice&&<div role="alert" className="alert">{notice}</div>}{busy&&<div className="busy">{busy}… {progress}</div>}
    <div hidden={manager}><section><h2>1 · 导入品牌 PDF 并选择上新页</h2>
      <input type="file" accept="application/pdf,.pdf" aria-label="选择本期PDF" onChange={e=>{const f=e.target.files?.[0];if(f)void importPdf(f);e.target.value='';}}/>
      {documents.map(doc=><div key={doc.digest} className="doc"><strong>{doc.digest.slice(0,12)}…</strong> 共 {doc.pages} 页 · 已选 {selectedPages[doc.digest]?.length||0} 页 · {doc.candidates.length} 处所选页编码候选
        <div className="row"><input aria-label="上新页码" placeholder="PDF阅读器页码（从1起），例如14-16,25,27-28" value={pageRanges[doc.digest]||''}
          onChange={e=>setPageRanges(old=>({...old,[doc.digest]:e.target.value}))}/><button onClick={()=>void selectDocumentPages(doc)}>确定页码</button></div>
        <div className="pages">{(selectedPages[doc.digest]||[]).map(page=><button key={page} className={reviewed[doc.digest]?.includes(page)?'done':''}
          onClick={()=>void openPage(doc.digest,page)}>{page}</button>)}</div>
      </div>)}
      {sourcePage&&<div className="source"><h3>原文第 {sourcePage.page} 页 · {sourcePage.candidates.length} 处候选</h3>
        {preview&&<img src={preview} alt={`品牌原文第${sourcePage.page}页`}/>}<p>请对照原页检查 Markdown 草稿、表格、旧价与备注。{sourcePage.review.reasons.join('、')}</p>
        <details><summary>查看本页 Markdown 文本草稿</summary><pre className="markdown">{markdown}</pre></details>
        <input placeholder={sourcePage.review.reasons.includes('TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED')?'本页文字无法提取，请写下核对结论':'补充说明（可选；发现漏识别价格请先补录）'} value={currentNote} onChange={e=>setCurrentNote(e.target.value)}/>
        <button onClick={markPage}>我已检查本页全部内容</button>
        {pageMessage&&<p className="inline-message" role="status">{pageMessage}</p>}
        <div className="row"><input placeholder="原文另有款号，手工填入" value={manualCode} onChange={e=>setManualCode(e.target.value)}/>
          <input placeholder="摘录原文内容或价格" value={manualText} onChange={e=>setManualText(e.target.value)}/>
          <button className="quiet" onClick={addManual}>补入漏识别款号</button></div></div>}
      <p>已查看 {reviewedCount}/{totalPages} 个选中页。未选中的页不会进入本期标准；图片页和跨页价格必须人工补录并核对。</p></section>
    <section><h2>2 · 确认价格与核验范围</h2>
      <p>{Object.keys(decisions).length}/{codes.size} 款已作出决定；按所选 PDF 页整表确认，排除项需注明原因。</p>
      <BulkReviewTable key={JSON.stringify(selectedPages)} candidates={codes} decisions={decisions} disabled={!!busy} saved={bulkDraft} onDraft={setBulkDraft}
        onSource={c=>void choose(c)}
        onEdit={code=>{auditChange('row.confirmation_revoked',decisions[code]||null,null,{code});setDecisions(old=>{const next={...old};delete next[code];return next;});setStandard(undefined);}}
        onChannelsChange={()=>{auditChange('table.confirmations_revoked',decisions,Object.fromEntries(Object.entries(decisions).filter(([,d])=>d.kind==='exclude')));setDecisions(old=>Object.fromEntries(Object.entries(old).filter(([,d])=>d.kind==='exclude')));setStandard(undefined);}}
        onConfirm={async rows=>{
          await audited('table.confirm',async()=>{
            await auditEvent('standard.bulk_review_staged',{object_ids:rows.map(r=>r.code),confirmation_mode:'bulk_table',before:decisions,after:rows,rows});
          });
          setDecisions(old=>({...old,...Object.fromEntries(rows.map(row=>[row.code,{kind:'include' as const,row}]))}));
          setStandard(undefined);setSelected(undefined);
        }}/>
      {selected&&<div className="editor"><h3>修正原文记录 {selected.code}</h3><p className="quote">原文：{selected.regions[0].text}</p>
        <p>提取提示：{selected.reasons.join('、')}。价格口径请确认是基础销售价。</p>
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
        {documents.length>1?`（文件 ${doc.digest.slice(0,12)}…）`:''}</label>)}
      <div className="row"><input placeholder="本期批次编号（试用可用 TEST- 开头）" value={batch} onChange={e=>{setBatch(e.target.value);setStandard(undefined);}}/>
        <button disabled={!!busy||!documents.length||auditState.pending>0||auditState.failed>0} onClick={submitStandard}>提交本人确认的标准版本</button></div>
      {activityError?.label==='确认标准'&&<p className="inline-message" role="alert">{activityError.message}</p>}
      {standard&&<p className="success">{batch.startsWith('TEST-')?'技术样例标准（非正式业务审核）':'已确认标准'} {standard.standard_id} · {standard.content_hash.slice(0,12)}… · {standard.rows.length} 款</p>}
    </section>
    <BatchPanel key={standard?.standard_id||'unconfirmed'} standard={standard} onRestore={restoreStandard} saved={batchDraft} onDraft={setBatchDraft}/></div>
    {manager&&<AuditPanel/>}
    <footer>本工具只读核验已上架商品，操作日志正常保存在本机。</footer>
  </main>;
}

