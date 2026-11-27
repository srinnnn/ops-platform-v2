import React, {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import './style.css';
import {ScopeCounts,QuickPreparation,BUSINESS_MODULES,BUSINESS_LABELS} from './quick-preparation';
import {ConnectionCard,LiveProgress,AuditBrowser,connectionReady} from './business-ui';
import {ClassifiedResults,GiftSummary,GiftReasonDetails} from './report-components';

declare const __BIORE_UI_VERSION__:string;
document.documentElement.dataset.uiVersion=__BIORE_UI_VERSION__;
type RecordData = {[key: string]: any};
const BASE = '/api/v1';
const MODULES: Record<string,string> = {...BUSINESS_LABELS,formula:'历史公式自检'};
const FIELDS: Record<string,string> = {item_id:'商品 ID',sku_id:'SKU ID',label:'名称',activity_price:'活动价',official_discount:'官方立减',coupon_discount:'商品券',item_discount:'单品立减',target_price:'目标到手价',coupon_id:'券 ID',threshold:'券门槛',gift:'赠品信息',gift_id:'赠品 ID',gift_quantity:'赠品数量',use_start:'使用开始',use_end:'使用结束',claim_start:'领取开始',claim_end:'领取结束'};
const ROLE: Record<string,string> = {combined:'单会话',merchant:'商家后台',buyer:'买家页面'};
const STATUS: Record<string,string> = {PASS:'通过',FAIL:'异常',UNKNOWN:'无法判断',NOT_APPLICABLE:'不适用',INCOMPLETE:'未完成'};
const giftStandard=(entry:RecordData)=>entry.expected_gifts!==null&&entry.expected_gifts!==undefined
  ?entry.expected_gifts.map((g:RecordData)=>`${g.gift_id} × ${g.quantity}`).join(' + ')||'原表明确无赠品'
  :entry.expected_gift_names!==null&&entry.expected_gift_names!==undefined
    ?entry.expected_gift_names.map((g:RecordData)=>g.name+(g.quantity===null?'（数量未注明）':` × ${g.quantity}`)).join(' + ')||'原表明确无赠品'
    :'未提供可识别规则';
const iso = (s:string) => { if(!s) throw Error('请填写本期活动有效期；它用于筛选优惠，不是程序运行时间'); return new Date(s).toISOString(); };
let auth=sessionStorage.getItem('biore-ui-token') || '';
if(location.hash.startsWith('#token=')) { auth=decodeURIComponent(location.hash.slice(7));sessionStorage.setItem('biore-ui-token',auth);history.replaceState(null,'',location.pathname); }
async function api(path:string, method='GET', body?:unknown):Promise<any> {
  const options:RequestInit={method,headers:{Authorization:`Bearer ${auth}`}};
  if(body instanceof FormData) options.body=body;
  else if(body!==undefined){(options.headers as Record<string,string>)['Content-Type']='application/json';options.body=JSON.stringify(body);}
  const r=await fetch(BASE+path,{...options,cache:'no-store'});const servedVersion=r.headers.get('X-Biore-Version');
  if(servedVersion&&servedVersion!==__BIORE_UI_VERSION__){const next=new URL(location.href);next.searchParams.set('ui',servedVersion);location.replace(next.href);throw Error('正在更新操作页面，请稍候');}
  let value:any;const raw=await r.text();
  try {value=JSON.parse(raw);} catch {value={detail:raw};}
  if(!r.ok) throw Error(typeof value.detail==='string'?value.detail:JSON.stringify(value.detail||value));
  return value;
}
function ResultDetail({result}:{result:RecordData}){
 if(result.gift_scope||result.display_details)return <GiftReasonDetails result={result}/>;
  const fields:Record<string,string>={expected:'预期值',actual:'实际值',difference:'有方向差额',tolerance:'价格阈值',comparisons:result.module==='gift'?'赠品逐项对照':'券逐项对照',unmatched:result.module==='gift'?'额外配置的赠品':'未匹配关联券',channels:'千牛与OMS分别核验',scope_note:'核对范围说明',related_sku_ids:'同商品其他已配SKU',matched_rows:'对应的后台导出记录',coupons:'券量明细',checked:'公式复算',issues:'公式缺口',evidence_id:'原始证据哈希',price_standard:'表格价格来源'};
  return <details><summary>查看对照明细与证据</summary>{Object.entries(fields).filter(([key])=>result[key]!==undefined).map(([key,label])=><div key={key}><strong>{label}</strong><pre>{typeof result[key]==='object'?JSON.stringify(result[key],null,2):String(result[key])}</pre></div>)}</details>;
}
function SellerPriceSummary({run,plan}:{run:RecordData;plan:RecordData|null}){
  const results=run?.report?.results?.filter((r:RecordData)=>r.module==='price')||[];
  if(run?.price_source!=='seller_common'||!results.length)return null;
  return <section className="card seller-prices" aria-label="后台普惠券后价比较"><p className="eyebrow">后台普惠价格</p><h2>后台普惠券后价与表格比较</h2><p className="price-scope">卖家后台普惠口径，不代表每个买家的个人结算价。仅覆盖一件该SKU；以下价格代表各行所示采集时点。</p><div className="table-wrap"><table><thead><tr><th>商品 / SKU</th><th>表格到手价</th><th>后台普惠券后价</th><th>差额 / 阈值</th><th>结论</th><th>采集时间与优惠组成</th></tr></thead><tbody>{results.map((r:RecordData)=><tr key={r.entry_id}><td>{r.item_id}<br/><small>{r.sku_id||'—'}</small></td><td>{r.expected??plan?.entries?.find((e:RecordData)=>e.id===r.entry_id)?.target_price??'—'} 元{(r.price_standard||plan?.entries?.find((e:RecordData)=>e.id===r.entry_id)?.source?.saved_formula_values?.target_price)&&<small className="stock-note">{'采用Excel已保存金额'}</small>}</td><td><strong>{r.actual!==undefined?r.actual+' 元':'—'}</strong></td><td>{r.difference!==undefined?`${Number(r.difference)>0?'+':''}${r.difference} 元`:'—'}<br/><small>阈值 {r.tolerance??plan?.price_tolerance??'—'} 元</small></td><td><span className={`status ${r.status}`}>{STATUS[r.status]}</span><small className="stock-note">{r.reason}</small></td><td>{r.captured_at?new Date(r.captured_at).toLocaleString('zh-CN'):'未取得有效价格时间'}{r.actual!==undefined&&<details><summary>查看活动价与优惠组成</summary><p>一口价 {r.origin_price} 元；活动价基数 {r.activity_price} 元</p><ul>{[...(r.discounts||[]),...(r.extra_discounts||[])].map((d:RecordData,i:number)=><li key={i}>{d.title}：−{d.amount} 元</li>)}</ul><small>活动价基数减去以上优惠，得到后台普惠券后价。一口价与活动价可能不同。</small></details>}</td></tr>)}</tbody></table></div></section>;
}
function StockSummary({run,onRefresh}:{run:RecordData;onRefresh?:()=>void}){
  const results=run?.report?.results?.filter((r:RecordData)=>r.module==='stock')||[];
  if(!results.length)return null;
  const labels:Record<string,string>={SUFFICIENT:'很充足',LOW:'临近耗尽',EXHAUSTED:'已耗尽',ENDED:'已结束',UNKNOWN:'无法判断',NOT_APPLICABLE:'当前无可领取券'};
  const rows=results.flatMap((r:RecordData)=>{
    const captured=r.captured_at||run.observations?.find((o:RecordData)=>o.entry_id===r.entry_id&&o.module==='stock')?.captured_at;
    return (r.coupons?.length?r.coupons:[null]).map((c:RecordData|null)=>{
      const state=c?(c.availability||(/结束/.test(c.reason)?'ENDED':c.status==='PASS'?'SUFFICIENT':c.remaining===0?'EXHAUSTED':'LOW')):r.status==='NOT_APPLICABLE'?'NOT_APPLICABLE':'UNKNOWN';
      return {r,c,captured,state};
    });
  });
  return <section className="card stock-summary" aria-label="本次券量快照"><div className="section-head"><div><p className="eyebrow">当前券量</p><h2>当前券量查询结果</h2></div>{onRefresh&&<button onClick={onRefresh}>重新核查当前券量</button>}</div><p>以下为本次采集时点的数量快照。需要最新数量时重新核查，无需持续开着程序。</p><div className="stock-legend"><span className="stock-badge SUFFICIENT">绿色 · 很充足</span><span className="stock-badge LOW">黄色 · 临近耗尽</span><span className="stock-badge EXHAUSTED">红色 · 已耗尽</span><span className="stock-badge UNKNOWN">灰色 · 无法判断 / 已结束</span></div><div className="table-wrap"><table><thead><tr><th>商品 / SKU</th><th>优惠券</th><th>总量</th><th>已领</th><th>剩余数量</th><th>状态</th><th>采集时间</th></tr></thead><tbody>{rows.map(({r,c,captured,state}:RecordData,i:number)=><tr key={i}><td>{r.item_id}<br/><small>{r.sku_id||'—'}</small></td><td>{c?.amount!==undefined&&c?.amount!==null?`¥${c.amount} 券`:c?'适用券':'—'}{c&&<><br/><small>{c.coupon_id}</small></>}</td><td>{c?.total??'—'}</td><td>{c?.claimed??(c?c.total-c.remaining:'—')}</td><td><strong className={`stock-count ${state}`}>{c?c.remaining.toLocaleString('zh-CN')+' 张':'—'}</strong>{c&&state==='ENDED'&&<small className="stock-note">不能新领取</small>}</td><td><span className={`stock-badge ${state}`}>{labels[state]}</span>{!c&&<small className="stock-note">{r.reason}</small>}</td><td>{captured?new Date(captured).toLocaleString('zh-CN'):'未取得采集时间'}</td></tr>)}</tbody></table></div><p className="stock-footnote">预警线按本次冻结计划执行{results[0].warning_remaining!==undefined&&results[0].warning_remaining!==null?`：剩余 ≤ ${results[0].warning_remaining} 张`:results[0].warning_ratio?`：剩余比例 ≤ ${Number(results[0].warning_ratio)*100}%`:'（详见该历史计划）'}。同一张券可能对应多个SKU，不将各行剩余数量相加。这里只表示新领券额度。</p></section>;
}
function App(){
 const [token]=useState(auth),[tab,setTab]=useState('准备'),[dashboard,setDashboard]=useState<RecordData|null>(null);
 const [plan,setPlan]=useState<RecordData|null>(null),[run,setRun]=useState<RecordData|null>(null),[detail,setDetail]=useState<RecordData|null>(null);
 const [reportPlan,setReportPlan]=useState<RecordData|null>(null),[reportStatus,setReportStatus]=useState<RecordData|null>(null);
 const reportRequest=useRef(0),executionRequest=useRef(0),executionHydrated=useRef<string|null>(null);
 const [error,setError]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[exiting,setExiting]=useState(false),[pairCode,setPairCode]=useState('');
 const [alertFilter,setAlertFilter]=useState('unread'),[alertPage,setAlertPage]=useState(0),[historyPage,setHistoryPage]=useState(0);
 const completionSeen=useRef<{id:string;at:number}|null>(null);
 const activeRun=useRef<string|null>(null),loadedReport=useRef<string|null>(null),polling=useRef(false);
 const ready=connectionReady(dashboard),alerts:RecordData[]=dashboard?.alerts||[],unread=alerts.filter(a=>!a.user_confirmed_at);
 const runChoices=(dashboard?.runs||[]).map((r:RecordData)=>({...r,title:dashboard?.plans?.find((p:RecordData)=>p.id===r.plan_id)?.title||'核验记录'}));
 const filteredAlerts=alerts.filter(a=>alertFilter==='all'||!a.user_confirmed_at),alertShown=filteredAlerts.slice(alertPage*15,alertPage*15+15);
 const running=run?.status==='RUNNING',allFive=!!plan&&BUSINESS_MODULES.every(m=>plan.modules.includes(m))&&plan.modules.length===5;
 const showProgress=!!run;
 const phaseValid=!!plan&&new Date(plan.phase_start).getTime()<=Date.now()&&Date.now()<=new Date(plan.phase_end).getTime();
 async function refreshWorkspace(){
  const generation=executionRequest.current,d=await api('/workspace');setDashboard(d);
  const current=d.runs.find((r:RecordData)=>r.status==='RUNNING');
  if(current&&generation===executionRequest.current&&(activeRun.current!==current.id||executionHydrated.current!==current.id)){
   const request=++executionRequest.current;activeRun.current=current.id;
   const [status,executionPlan]=await Promise.all([api(`/runs/${current.id}/status`),api(`/plans/${current.plan_id}`)]);
   if(request===executionRequest.current&&activeRun.current===current.id){executionHydrated.current=current.id;setRun(status);setPlan(executionPlan);}
  }
  return d;
 }
 async function act(fn:()=>Promise<unknown>){setBusy(true);setError('');try{await fn();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
 async function loadReport(id:string,destination='报告',log=true){
  const request=++reportRequest.current;setTab(destination);
  const d=await api(`/runs/${id}`);
  const [p,status]=await Promise.all([api(`/plans/${d.run.plan_id}`),api(`/runs/${id}/status`)]);
  if(request!==reportRequest.current)return false;
  setDetail(d);setReportPlan(p);setReportStatus(status);
  if(log)await api(`/runs/${id}/view`,'POST',{});
  return true;
 }
 useEffect(()=>{if(!token||exiting)return;let alive=true;const refresh=()=>refreshWorkspace().catch(e=>{if(alive)setError(e.message);});void refresh();const timer=setInterval(refresh,10000);return()=>{alive=false;clearInterval(timer);};},[token,exiting]);
 useEffect(()=>{if(!token||exiting)return;let alive=true;const tick=async()=>{const id=activeRun.current;if(!id||polling.current)return;polling.current=true;try{const r=await api(`/runs/${id}/status`);if(!alive||id!==activeRun.current)return;setRun(r);if(r.report&&loadedReport.current!==id){if(completionSeen.current?.id!==id){completionSeen.current={id,at:Date.now()};setMessage('本轮处理已完成，正在打开报告。');return;}if(Date.now()-completionSeen.current.at<3000)return;if(alive&&id===activeRun.current&&await loadReport(id,'报告',false)){loadedReport.current=id;setMessage('本轮已结束，请查看五项结果和待悉知事项。');void refreshWorkspace();}}}catch(e){if(alive)setError(e instanceof Error?e.message:String(e));}finally{polling.current=false;}};const timer=setInterval(()=>void tick(),2000);return()=>{alive=false;clearInterval(timer);};},[token,exiting]);
 async function start(){if(!plan)return;if(!ready)throw Error('请先连接当前版本Chrome助手。');if(!allFive)throw Error('这份历史计划不属于新的五项完整核验，请重新导入机制表确认清单。');if(!phaseValid)throw Error('当前时间不在该活动有效期内，不能用今天的后台数据证明历史价格或未开始的活动。');const r=await api('/runs','POST',{plan_id:plan.id,auto_collect:true});++executionRequest.current;activeRun.current=r.id;executionHydrated.current=r.id;loadedReport.current=null;completionSeen.current=null;setRun(await api(`/runs/${r.id}/status`));setMessage('已开始完整核验，完成后自动生成报告。');await refreshWorkspace();}
 async function evidence(){if(!detail)return;const r=await fetch(`${BASE}/runs/${detail.run.id}/evidence-package`,{headers:{Authorization:`Bearer ${auth}`}});if(!r.ok)throw Error((await r.json()).detail);const url=URL.createObjectURL(await r.blob());const a=document.createElement('a');a.href=url;a.download=`biore-evidence-${detail.run.id}.zip`;a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);}
 function navigate(name:string){++reportRequest.current;setError('');setTab(name);if((name==='报告'||name==='记录')&&!detail){const r=runChoices.find((r:RecordData)=>r.report);if(r)void act(()=>loadReport(r.id,name));}}
 const btn=(text:string,fn:()=>Promise<unknown>,cls='')=><button className={cls} disabled={busy||exiting} onClick={()=>void act(fn)}>{text}</button>;
 return <div className="shell"><aside><div className="brand"><b>碧柔</b><span>活动复查</span></div><p className="eyebrow">业务核验工作台 · {dashboard?.version||'连接中'}</p><nav>{['准备','执行','报告','提醒','记录'].map(name=><button key={name} className={tab===name?'active':''} onClick={()=>navigate(name)}>{name}{name==='提醒'&&unread.length>0&&<span className="nav-count">{unread.length}</span>}</button>)}</nav><div className="sidebar-foot"><strong>每次完整核验五项</strong><small>优惠金额 · 优惠券 · 赠品<br/>到手价 · 券量</small><hr/><small>{dashboard?.identity?.windows_user} · {dashboard?.identity?.device}</small></div></aside><main>
 <header><div><p className="eyebrow">{tab==='准备'?'连接助手，导入标准':'碧柔活动复查'}</p><h1>{{准备:'建立本期复查清单',执行:'完整核验',报告:'核验结果',提醒:'提醒与待办',记录:'核验记录与证据'}[tab]}</h1></div><div className="header-actions"><span className={'connection '+(!dashboard||dashboard.runtime_error?'bad':'')}>{exiting?'程序已退出':dashboard?.runtime_error?'服务异常':dashboard?'本地服务已连接':'未连接'}</span>{token&&dashboard&&btn('退出程序',async()=>{await api('/shutdown','POST',{});setExiting(true);setDashboard(null);setMessage('程序已退出，可以关闭页面。');},'secondary')}</div></header>
 {unread.length>0&&tab!=='提醒'&&<div className="reminder-banner"><span>有 {unread.length} 条提醒待查看</span><button className="secondary" onClick={()=>setTab('提醒')}>查看提醒</button></div>}
 {run?.auto_collection==='WAITING_LOGIN'&&tab!=='执行'&&<div className="scope-warning" role="alert">{run?.login_wait?.source==='oms'?'请在Chrome完成OMS登录，助手会自动继续剩余任务。':'请在Chrome完成卖家后台登录，助手会自动继续本轮剩余任务。'}</div>}{error&&<div className="notice bad" role="alert">{error}</div>}{message&&<div className="notice good" role="status">{message}</div>}
 {!token&&<section className="card"><h2>请从桌面程序打开</h2><p>关闭旧页面，双击BioreReview.exe，使用程序自动打开的新页面。</p></section>}
 {token&&tab==='准备'&&<><ConnectionCard dashboard={dashboard} code={pairCode} busy={busy} onPair={()=>void act(async()=>setPairCode((await api('/pair/code','POST',{scope:'merchant'})).code))} onRevoke={id=>void act(async()=>{await api('/pair/revoke','POST',{id});await refreshWorkspace();})}/><QuickPreparation api={api} connected={ready} onPlan={async p=>{if(running){setTab('执行');setMessage('本轮仍在核验，请等待完成后再开始下一轮。');return;}++executionRequest.current;activeRun.current=null;executionHydrated.current=null;completionSeen.current=null;loadedReport.current=null;setRun(null);setPlan(p);setTab('执行');setMessage('已确认全量商品清单，可以一键开始五项核验。');await refreshWorkspace();}}/></>}
 {token&&tab==='执行'&&<>{showProgress?<LiveProgress status={run!}/>:<section className="card"><p className="eyebrow">第四步 · 一键完整核验</p><h2>{plan?plan.title:'选择本期清单'}</h2>{plan?<><p>共 {plan.entries.length} 条商品，每条自动核验五项，结束后自动展示报告。</p><div className="check-types">{BUSINESS_MODULES.map(m=><span key={m}>{BUSINESS_LABELS[m]}</span>)}</div>{!ready&&<div className="scope-warning">Chrome助手尚未连接。请回到“准备”完成第一步。</div>}{!allFive&&<div className="scope-warning">这是历史模块配置，保留供查看。请重新导入机制表，建立五项完整核验清单。</div>}{!phaseValid&&<div className="scope-warning">当前不在这期活动有效期内。历史价格需要当期证据，不能用当前后台数据追溯。</div>}<button className="start-review" disabled={busy||!ready||!allFive||!phaseValid} onClick={()=>void act(start)}>一键开始五项完整核验</button></>:<p>先在“准备”连接助手、上传表格并确认全量商品清单。</p>}</section>}
 </>}
 {token&&tab==='报告'&&<>{detail?.run?.report?<><section className="card report-overview"><div className="section-head"><h2>{detail.run.status==='INTERRUPTED'?'本轮核验已中断':detail.run.report.conclusion==='INCOMPLETE'?'已结束，有待确认项':'本轮核验结果'}</h2>{btn('导出整合审计包',evidence,'secondary')}</div><div className="report-context"><strong>{reportPlan?.title} · {reportPlan?.entries.length}条核查记录</strong><span>{reportPlan&&<ScopeCounts entries={reportPlan.entries}/>}</span><span>采集时间：{new Date(detail.run.started_at).toLocaleString('zh-CN')}</span></div><div className="result-totals">{[['PASS','通过'],['FAIL','异常'],['UNKNOWN','待确认'],['NOT_APPLICABLE','不适用']].map(([key,label])=><div key={key} className={key}><strong>{detail.run.report.counts[key]||0}</strong><span>{label}</span></div>)}</div>{detail.run.report.gift_rule_counts&&<p>另核对订单加赠 {detail.run.report.gift_rule_results.length} 条：通过 {detail.run.report.gift_rule_counts.PASS||0} · 配置差异 {detail.run.report.gift_rule_counts.FAIL||0} · 待确认 {detail.run.report.gift_rule_counts.UNKNOWN||0} · 不适用 {detail.run.report.gift_rule_counts.NOT_APPLICABLE||0}。与上面的商品记录分开计数。</p>}{detail.run.report.interrupted&&<div className="scope-warning">本轮中途结束，不能作为完整核验报告。缺失证据仍保留待确认。</div>}{detail.run.report.results.some((r:RecordData)=>r.module==='formula')&&<p className="muted">这是历史六模块报告，保留当时结果。新建清单固定核验五项，不再要求业务人员核对公式。</p>}{!!reportPlan?.scope_adjustments?.excluded_reviewed?.length&&<details><summary>有 {reportPlan.scope_adjustments.excluded_reviewed.length} 行缺商品ID已确认排除</summary>{reportPlan.scope_adjustments.excluded_reviewed.map((x:RecordData,i:number)=><p key={i}>{x.sheet} 第{x.row}行：{x.reason}。若实际属于商品，请补齐ID后加入新清单。</p>)}</details>}</section>
 {reportStatus&&reportStatus.id===detail.run.id&&reportStatus.progress&&<LiveProgress status={reportStatus}/>}<ClassifiedResults key={detail.run.id} run={detail.run} findings={detail.findings||[]} labels={MODULES} renderDetail={r=><ResultDetail result={r}/>} renderSpecial={(module,results)=>{const filtered={...detail.run,report:{...detail.run.report,results}};return module==='gift'?<GiftSummary run={filtered} plan={reportPlan}/>:module==='price'?<SellerPriceSummary run={filtered} plan={reportPlan}/>:<StockSummary run={filtered}/>;}} onConfirmAll={async(ids)=>{await api(`/runs/${detail.run.id}/acknowledgements`,'POST',{finding_ids:ids,confirm_all:true});setDetail(await api(`/runs/${detail.run.id}`));await refreshWorkspace();}} onSave={async(id,action,note)=>{await api(`/findings/${id}/actions`,'POST',{action,note});setDetail(await api(`/runs/${detail.run.id}`));await refreshWorkspace();}}/></>:<section className="card"><h2>{running?'本轮正在核验':'还没有选择报告'}</h2><p>{running?'完成后自动显示结果，可在“执行”查看实时进度。':'从下方选择已经结束的批次。'}</p></section>}
 <section className="card"><h2>历史核验报告</h2><div className="table-wrap"><table><thead><tr><th>采集时间</th><th>清单</th><th>状态</th><th>操作</th></tr></thead><tbody>{runChoices.slice(historyPage*10,historyPage*10+10).map((r:RecordData)=><tr key={r.id}><td>{new Date(r.started_at).toLocaleString('zh-CN')}</td><td>{r.title}</td><td>{r.status==='RUNNING'?'核验中':r.status==='INTERRUPTED'?'已中断':'已结束'}</td><td><button className="secondary" disabled={busy} onClick={()=>void act(()=>loadReport(r.id))}>查看</button></td></tr>)}</tbody></table></div><div className="pagination"><button className="secondary" disabled={!historyPage} onClick={()=>setHistoryPage(historyPage-1)}>上一页</button><span>{historyPage+1}/{Math.max(1,Math.ceil(runChoices.length/10))}</span><button className="secondary" disabled={(historyPage+1)*10>=runChoices.length} onClick={()=>setHistoryPage(historyPage+1)}>下一页</button></div></section></>}
 {token&&tab==='提醒'&&<section className="card"><div className="section-head"><h2>提醒与待办</h2><label className="field">显示<select value={alertFilter} onChange={e=>{setAlertFilter(e.target.value);setAlertPage(0);}}><option value="unread">未查看（{unread.length}）</option><option value="all">全部（{alerts.length}）</option></select></label></div><p>核验异常和证据缺口在对应报告中逐项展示。确认已看到提醒，不代表问题已修复。</p>{alertShown.map(a=><article className="alert-row" key={a.id}><div><strong>{a.title}</strong><p>{a.message}</p><small>{new Date(a.created_at).toLocaleString('zh-CN')}</small></div><div className="alert-actions">{btn('查看对应报告',()=>loadReport(a.run_id),'secondary')}{!a.user_confirmed_at&&btn('确认已看到',async()=>{await api(`/alerts/${a.id}/confirm`,'POST',{});await refreshWorkspace();},'secondary')}</div></article>)}{!filteredAlerts.length&&<p>当前没有{alertFilter==='unread'?'未查看的':''}提醒。每轮报告的“告知清单”可查看全部异常和缺口。</p>}<div className="pagination"><button className="secondary" disabled={!alertPage} onClick={()=>setAlertPage(alertPage-1)}>上一页</button><span>{alertPage+1}/{Math.max(1,Math.ceil(filteredAlerts.length/15))}</span><button className="secondary" disabled={(alertPage+1)*15>=filteredAlerts.length} onClick={()=>setAlertPage(alertPage+1)}>下一页</button></div></section>}
 {token&&tab==='记录'&&<AuditBrowser onExport={()=>void act(evidence)} api={api} run={detail?{...detail.run,entries:reportPlan?.entries}:null} choices={runChoices} onSelect={id=>void act(()=>loadReport(id,'记录'))}/>}
 <footer>仅查询后台，不修改商家配置。报告和证据保存在本机。</footer></main></div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
