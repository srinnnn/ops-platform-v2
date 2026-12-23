import React, {useEffect, useId, useRef, useState} from 'react';
import {AnimatePresence,motion,useReducedMotion} from 'motion/react';
import {downloadCatalog} from '../downloads/catalog.js';
import BioreToolkit, {AnfHcoToolkit,BapeToolkit,isAnfHcoToolkitBrand} from '../downloads/BioreToolkit';
import {bioreBrand} from '../api/p4';
import BrandDiscovery from '../downloads/BrandDiscovery.jsx';
import {apiFetch, API} from '../api/http.js';
import WorkspaceHeading from '../ui/WorkspaceHeading.jsx';
import UiIcon from '../ui/UiIcon.jsx';
import BrandLogo, {hasBrandArtwork} from '../ui/BrandLogo.jsx';
import BrandPreview from '../ui/BrandPreview.jsx';
import FloatingPanel from '../ui/FloatingPanel.jsx';
import './DownloadsPage.css';

const formatSize=size=>size<1048576 ? `${Math.max(1,Math.ceil(size/1024))} KB` : `${(size/1048576).toFixed(1)} MB`;
const formatDate=date=>new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Shanghai'}).format(new Date(date));

function BrandFilter({catalog,selected,onSelect}) {
  const [open,setOpen]=useState(false);
  const [query,setQuery]=useState('');
  const anchorRef=useRef(null);
  const panelId=useId();
  const options=[{code:'',name:'全部品牌'},...catalog].filter(b=>b.name.toLowerCase().includes(query.toLowerCase()));
  const select=code=>{onSelect(code);setOpen(false);anchorRef.current?.focus();};
  const close=()=>setOpen(false);
  const navigate=event=>{
    if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
    const nodes=[...document.getElementById(panelId).querySelectorAll('[role=option]')];
    if(!nodes.length)return;
    event.preventDefault();
    const current=nodes.indexOf(document.activeElement);
    const next=event.key==='Home' ? 0 : event.key==='End' ? nodes.length-1 : current<0 ? (event.key==='ArrowDown' ? 0 : nodes.length-1) : (current+(event.key==='ArrowDown' ? 1 : -1)+nodes.length)%nodes.length;
    nodes[next].focus();
  };
  return <div className="download-brand-filter">
    <button ref={anchorRef} className="download-brand-trigger" type="button" aria-label="筛选下载品牌" aria-haspopup="dialog" aria-expanded={open} aria-controls={panelId} onClick={()=>{setQuery('');setOpen(!open);}}><span>{catalog.find(b=>b.code===selected)?.name || '全部品牌'}</span><span className={`download-chevron${open ? ' is-open' : ''}`} aria-hidden="true">⌄</span></button>
    <FloatingPanel open={open} anchorRef={anchorRef} onClose={close} label="选择下载品牌" id={panelId} minWidth={440}>
      <div className="floating-panel-heading"><strong>选择品牌</strong><button type="button" aria-label="关闭品牌选择" onClick={()=>{close();anchorRef.current?.focus();}}>×</button></div>
      <div className="floating-panel-scroll" onKeyDown={navigate}><input className="floating-panel-search" data-autofocus aria-label="搜索下载品牌" placeholder="搜索英文或中文品牌名" value={query} onChange={e=>setQuery(e.target.value)}/><div role="listbox" aria-label="下载品牌选项">{options.map(b=><button className="download-brand-option" type="button" role="option" aria-selected={selected===b.code} key={b.code} onClick={()=>select(b.code)}><span>{b.name}</span>{selected===b.code && <span aria-hidden="true">✓</span>}</button>)}</div>{!options.length && <p className="download-filter-empty">没有匹配的品牌</p>}</div>
    </FloatingPanel>
  </div>;
}

function VersionDownload({name,releases}) {
  const [open,setOpen]=useState(false);
  const anchorRef=useRef(null);
  const panelId=useId();
  return <>
    <button ref={anchorRef} type="button" className="download-package-button" aria-label={`下载${name}，选择版本`} aria-haspopup="dialog" aria-expanded={open} aria-controls={panelId} onClick={()=>setOpen(!open)}><UiIcon name="download"/>下载工具包<span className={`download-chevron${open ? ' is-open' : ''}`} aria-hidden="true">⌄</span></button>
    <FloatingPanel open={open} anchorRef={anchorRef} onClose={()=>setOpen(false)} label={`${name} · 版本下载`} id={panelId} minWidth={440}>
      <div className="floating-panel-heading"><strong>选择下载版本 · {releases.length} 个版本</strong><button type="button" aria-label="关闭版本选择" onClick={()=>{setOpen(false);anchorRef.current?.focus();}}>×</button></div>
      <div className="floating-panel-scroll"><ol className="package-version-list">{releases.map((r,index)=><li key={r.id}><div className="package-version-title"><strong>{r.version}</strong>{index===0 && <span>最新版</span>}<a href={r.url} download={r.filename} aria-label={`下载${name} ${r.version}`}>下载 <UiIcon name="download"/></a></div><small>{formatDate(r.uploaded_at)} · {formatSize(r.size)} · {r.uploaded_by}</small>{r.notes && <p>{r.notes}</p>}</li>)}</ol></div>
    </FloatingPanel>
  </>;
}

function UploadDialog({brand,tool,onClose,onPublished}) {
  const [name,setName]=useState(tool?.name || '');
  const [version,setVersion]=useState('');
  const [notes,setNotes]=useState('');
  const [file,setFile]=useState(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const focusRef=useRef(null);
  const dialogRef=useRef(null);
  useEffect(()=>{const previous=document.activeElement;focusRef.current?.focus();return ()=>previous?.focus();},[]);
  const keydown=event=>{
    if(event.key==='Escape' && !busy)onClose();
    if(event.key==='Tab') {
      const nodes=[...dialogRef.current.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled)')];
      if(event.shiftKey && document.activeElement===nodes[0]){event.preventDefault();nodes.at(-1)?.focus();}
      if(!event.shiftKey && document.activeElement===nodes.at(-1)){event.preventDefault();nodes[0]?.focus();}
    }
  };
  async function submit(event) {
    event.preventDefault();if(busy)return;setError('');
    if(!file || !/\.(zip|7z|rar)$/i.test(file.name)){setError('请选择 ZIP、7Z 或 RAR 压缩包');return;}
    if(file.size>200*1048576){setError('压缩包不能超过 200 MB');return;}
    setBusy(true);
    try {
      const query=new URLSearchParams({name:name.trim(),version:version.trim(),notes,filename:file.name,tool_id:tool?.id || ''});
      const response=await apiFetch(`${API}/tool-packages/${brand.code}/releases?${query}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});
      const payload=await response.json();
      if(!response.ok)throw new Error(typeof payload.detail==='string' ? payload.detail : payload.message || '上传失败，请检查文件和版本号后重试');
      await onPublished();
    } catch(failure){setError(failure.message);setBusy(false);}
  }
  return <div className="package-upload-backdrop"><section className="package-upload-dialog" role="dialog" aria-modal="true" aria-labelledby="upload-title" ref={dialogRef} onKeyDown={keydown}>
    <div className="download-section-heading"><h2 id="upload-title">{tool ? '上传新版本' : '发布工具包'}</h2><button type="button" aria-label="关闭上传窗口" onClick={onClose} disabled={busy}>×</button></div><p>{brand.name}</p>
    <form onSubmit={submit}>
      <label>工具名称<input ref={tool ? undefined : focusRef} value={name} onChange={e=>setName(e.target.value)} maxLength={100} required disabled={busy || Boolean(tool)} placeholder="例如：日报生成工具"/></label>
      <label>版本号<input ref={tool ? focusRef : undefined} value={version} onChange={e=>setVersion(e.target.value)} maxLength={40} required disabled={busy} placeholder="例如：1.0.0"/></label>
      <label>压缩包<input type="file" accept=".zip,.7z,.rar" required disabled={busy} onChange={e=>setFile(e.target.files?.[0] || null)}/></label><small>支持 ZIP、7Z、RAR，单文件最多 200 MB。新版本保留历史文件。</small>
      <label>更新说明<textarea value={notes} onChange={e=>setNotes(e.target.value)} maxLength={2000} rows={3} disabled={busy} placeholder="本次更新了什么？"/></label>
      {error && <p className="package-upload-error" role="alert">{error}</p>}
      <div className="package-upload-actions"><button type="button" onClick={onClose} disabled={busy}>取消</button><button className="download-package-button" disabled={busy}>{busy ? '正在上传，请稍候…' : '上传并发布'}</button></div>
    </form>
  </section></div>;
}

function DownloadCard({brand,tool,onUpload}) {
  const latest=tool?.latest;
  const releases=tool?.releases || [];
  const composite=Array.from(brand.name?.trim() || '').length > 12;
  const name=tool?.name || `${brand.name} 工具包`;
  return <article className={`download-card${latest ? ' is-available' : ''}${composite ? ' is-composite-card' : ''}`}>
    <div className="download-card-top"><BrandPreview brand={brand}><span className="download-package-icon"><BrandLogo code={brand.code} name={brand.name} layout="preview" label={`${brand.name} Logo`}/></span></BrandPreview><span className="download-status"><i/>{latest ? '可下载' : '待上传'}</span></div>
    <div className="download-card-copy"><BrandPreview brand={brand} as="div" className="download-brand-copy-preview"><h3 title={name}>{name}</h3></BrandPreview></div>
    <dl className="download-metadata"><div><dt>最新版本</dt><dd>{latest?.version || '待发布'}</dd></div><div><dt>更新日期</dt><dd>{latest ? formatDate(latest.uploaded_at) : '—'}</dd></div>{latest && <><div><dt>文件大小</dt><dd>{formatSize(latest.size)}</dd></div><div><dt>上传人</dt><dd>{latest.uploaded_by}</dd></div></>}</dl>
    <div className="download-card-footer">{latest && <VersionDownload name={name} releases={releases}/>}
      {onUpload && <button className="package-upload-button" type="button" onClick={()=>onUpload(brand,tool)}>{tool ? '上传新版本' : '上传工具包'}</button>}
    </div>
  </article>;
}

export default function DownloadsPage({initialCatalog=downloadCatalog, available=false, spaceTheme=false, directoryLoading=false, directoryError='', onRetryDirectory}) {
  const reduced=useReducedMotion();
  const [catalog,setCatalog]=useState(initialCatalog);
  const requestedBrand=spaceTheme ? new URLSearchParams(window.location.search).get('brand_id') || '' : '';
  const initialBrand=/^[A-Za-z0-9_-]{1,128}$/.test(requestedBrand) ? requestedBrand : '';
  const [selected,setSelected]=useState(initialBrand);
  const [view,setView]=useState(initialBrand ? 'brand' : 'discover');
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [upload,setUpload]=useState(null);
  const [success,setSuccess]=useState('');
  const load=async()=>{
    if(!available){setCatalog(initialCatalog);setLoading(false);return;}
    setLoading(true);setError('');
    try {
      const response=await apiFetch(`${API}/tool-packages`);const payload=await response.json();
      if(!response.ok)throw new Error(payload.message || '工具目录加载失败，请重试');
      if(!Array.isArray(payload.brands) || payload.brands.some(b=>!Array.isArray(b.tools)))throw new Error('工具目录格式异常，请重新加载');
      setCatalog(payload.brands);
    } catch(failure){setError(failure.message);throw failure;}
    finally{setLoading(false);}
  };
  useEffect(()=>{load().catch(()=>{});},[available,initialCatalog]);
  const availableCount=catalog.reduce((n,b)=>n+b.tools.filter(t=>t.latest).length,0);
  const visible=selected ? catalog.filter(b=>b.code===selected) : catalog;
  const activeBrand=selected ? visible[0] : null;
  const bapeBrand=activeBrand?.name.trim().toUpperCase()==='BAPE' ? activeBrand : null;
  const anfHcoBrand=activeBrand && isAnfHcoToolkitBrand(activeBrand.code) ? activeBrand : null;
  const selectBrand=code=>{setSelected(code);setView(code ? 'brand' : view==='all' ? 'all' : 'discover');};
  const discover=()=>{setSelected('');setView('discover');};
  const showAll=()=>{setSelected('');setView('all');};
  const openUpload=(brand,tool)=>{if(!available)return;setSuccess('');setUpload({brand,tool});};
  const published=async()=>{setUpload(null);setSuccess('工具包已发布，最新版本和历史记录均可下载。');await load().catch(()=>{});};
  const pending=loading || directoryLoading;
  const failure=directoryError || error;
  return <section className={spaceTheme ? 'space-tools' : 'downloads-page'}>
    {!spaceTheme && !available && <p className="download-contract-note" role="status">品牌巡览与切换动效已保留；工具包发行目录、版本及发布权限契约待接入，当前不能上传或下载。</p>}
    {spaceTheme ? <><div className="space-heading"><h1>品牌工具集</h1><p>按需要准备桌面工具和浏览器扩展。</p></div>
      <div className="space-tools-grid">
        <section className="space-panel"><UiIcon name="check"/><h2>使用指南</h2><p>第一次使用，先确认项目需要哪些工具。</p><details><summary>查看准备步骤</summary><ol><li>在品牌工作台找到项目。</li><li>按项目要求准备客户端或扩展。</li><li>装好后回到项目开始操作。</li></ol></details></section>
        <section className="space-panel"><UiIcon name="data"/><h2>运营客户端</h2><p>在 Windows 电脑上运行需要本机处理的运营任务。</p></section>
        <section className="space-panel"><UiIcon name="brands"/><h2>Chrome 扩展</h2><p>在品牌后台执行网页任务时使用。</p></section>
      </div></> : <WorkspaceHeading eyebrow="TEAM TOOLS" title="下载专区" description="发现品牌工具，让日常工作更顺手。" aside={<span className="workspace-counter"><UiIcon name="download"/>{availableCount} 个工具可下载</span>}/>}
    <div className="download-view-toolbar"><div className="download-view-navigation">{view!=='discover' && <button type="button" className="download-discover-back" onClick={discover}><UiIcon name="arrow"/>返回品牌巡览</button>}<BrandFilter catalog={catalog} selected={selected} onSelect={selectBrand}/></div>
      {view!=='all' && (available || availableCount > 0) && <button type="button" className="download-all-button" onClick={showAll}><UiIcon name="brands"/>展示全部工具包</button>}
      {view==='all' && <span className="download-view-caption">全部工具包 · {catalog.length} 个品牌</span>}</div>
    {pending && <p role="status">正在读取工具目录…</p>}
    {failure && <div className="package-upload-error" role="alert">{failure}<button type="button" onClick={directoryError ? onRetryDirectory : ()=>load().catch(()=>{})}>重新加载</button></div>}
    {success && <p className="package-upload-success" role="status">{success}</p>}
    <AnimatePresence mode="wait" initial={false}><motion.div key={`${view}:${selected}`} className="download-mode-panel" data-view={view}
      initial={reduced ? false : {opacity:0,y:18,scale:.985}} animate={{opacity:1,y:0,scale:1}}
      exit={reduced ? {opacity:1} : {opacity:0,y:-10,scale:.995}} transition={{duration:reduced ? 0 : .24,ease:[.22,1,.36,1]}}>
    {view==='discover' && !pending && !failure && (catalog.length ? <BrandDiscovery catalog={catalog} onSelect={selectBrand} compact={spaceTheme}/> : <p role="status">暂无可展示的品牌。</p>)}
    {view==='brand' && activeBrand && <section className="download-brand-intro" aria-label="品牌工具详情">
      {hasBrandArtwork(activeBrand.code,activeBrand.name) && <div className="download-detail-logo"><BrandLogo code={activeBrand.code} name={activeBrand.name} label={`${activeBrand.name} 品牌 Logo`}/></div>}
      <div><h3>{activeBrand.name}</h3><p>{spaceTheme && (activeBrand.code===bioreBrand || bapeBrand || anfHcoBrand) ? '查看本品牌已发布的工具和安装指引。' : activeBrand.tools.some(tool=>tool.latest) ? '可查看已发布的工具版本。' : '该品牌暂无可下载的工具包。'}</p></div>
    </section>}
    {spaceTheme && !pending && !failure && view!=='discover' && visible.some(brand=>brand.code===bioreBrand) && <BioreToolkit brandId={bioreBrand}/>}
    {spaceTheme && !pending && !failure && view==='brand' && bapeBrand && <BapeToolkit key={bapeBrand.code} brandId={bapeBrand.code} applicationId={selected === initialBrand ? new URLSearchParams(window.location.search).get('application_id') : null}/>}
    {spaceTheme && !pending && !failure && view==='brand' && anfHcoBrand && <AnfHcoToolkit key={anfHcoBrand.code} brandId={anfHcoBrand.code}/>}
    {view!=='discover' && (available || visible.some(brand=>brand.tools.some(tool=>tool.latest))) && <>
      <div className="download-list-heading"><h3>{selected ? '品牌工具包' : '全部工具'}</h3></div>
      <div className="download-card-grid">{visible.filter(brand=>available || brand.tools.some(tool=>tool.latest)).map(brand=>
        <div className="download-brand-group" key={brand.code}>
          {brand.tools.length ? brand.tools.filter(tool=>available || tool.latest).map(tool=><DownloadCard key={tool.id} brand={brand} tool={tool} onUpload={available ? openUpload : undefined}/>)
          : <DownloadCard brand={brand} onUpload={openUpload}/>}
          {available && brand.tools.length>0 && <button type="button" className="package-new-tool" onClick={()=>openUpload(brand)} aria-label={`为${brand.name}发布新工具`}>＋ 发布新工具</button>}
        </div>)}</div>
    </>}
    </motion.div></AnimatePresence>
    {upload && <UploadDialog {...upload} onClose={()=>setUpload(null)} onPublished={published}/>}
  </section>;
}
