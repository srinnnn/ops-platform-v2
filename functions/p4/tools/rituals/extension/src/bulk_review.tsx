import React,{useEffect,useState} from 'react';
import type {Candidate,ReviewRow} from './protocol';
import {decimalFen} from './protocol';
import {auditChange,auditEvent,flushAudit} from './audit';
import type {ReviewDecision} from './review_scope';

type Draft={name:string;specification:string;amount:string};
export type BulkDraft={drafts:Record<string,Draft>;mini:boolean;wechat:boolean;processing?:boolean};
type Props={candidates:Map<string,Candidate[]>;decisions:Record<string,ReviewDecision>;disabled:boolean;
  onEdit:(code:string)=>void;onChannelsChange:()=>void;onSource:(candidate:Candidate)=>void;
  onConfirm:(rows:ReviewRow[])=>Promise<void>;saved?:BulkDraft;onDraft?:(draft:BulkDraft)=>void};

export function BulkReviewTable({candidates,decisions,disabled,onEdit,onChannelsChange,onSource,onConfirm,saved,onDraft}:Props){
  const [drafts,setDrafts]=useState<Record<string,Draft>>(saved?.drafts||{});
  const [mini,setMini]=useState(saved?.mini??true),[wechat,setWechat]=useState(saved?.wechat??true);
  const [message,setMessage]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{onDraft?.({drafts,mini,wechat,processing:busy});},[drafts,mini,wechat,busy,onDraft]);
  function value(code:string,items:Candidate[]):Draft{
    const decision=decisions[code];
    if(decision?.kind==='include')return {name:decision.row.name,specification:decision.row.specification,amount:(decision.row.price_minor/100).toFixed(2)};
    if(drafts[code])return drafts[code];
    const prices=[...new Set(items.map(c=>c.suggested_price_minor).filter((p):p is number=>p!==null))];
    const names=[...new Set(items.map(c=>c.suggested_name?.trim()).filter(Boolean))];
    const specs=[...new Set(items.map(c=>c.suggested_specification?.trim()).filter(Boolean))];
    return {name:names.length===1?names[0]!:'',specification:specs.length===1?specs[0]!:'',amount:prices.length===1?(prices[0]/100).toFixed(2):''};
  }
  const channels:ReviewRow['channels']=[];if(mini)channels.push('mini_program');if(wechat)channels.push('wechat_shop');
  function row(code:string,items:Candidate[]):ReviewRow|null{
    const d=value(code,items),price=decimalFen(d.amount);
    if(!d.name.trim()||!d.specification.trim()||price===null||!channels.length)return null;
    const regions=[...new Map(items.flatMap(c=>c.regions).map(r=>[JSON.stringify(r),r])).values()];
    if(!regions.length||regions.length>20)return null;
    return {code,name:d.name.trim(),specification:d.specification.trim(),price_minor:price,currency:'CNY',
      price_field:'base_sale_price',channels:[...channels],source_regions:regions,
      confirmation_note:'整表批量确认：操作者统一确认本表名称、规格、最终基础销售价及适用渠道；不是逐条点击确认。'};
  }
  const eligible=[...candidates].filter(([code])=>decisions[code]?.kind!=='exclude');
  const ready=eligible.map(([code,items])=>row(code,items)).filter((r):r is ReviewRow=>r!==null);
  const groups=new Map<string,[string,Candidate[]][]>();
  for(const entry of candidates){const region=entry[1][0]?.regions[0];const key=region?`${region.document_sha256}:${region.page}`:'unresolved';
    groups.set(key,[...(groups.get(key)||[]),entry]);}
  function edit(code:string,items:Candidate[],field:keyof Draft,text:string){
    const region=items[0]?.regions[0];
    auditChange(`row.${field}`,value(code,items)[field],text,{code,document_sha256:region?.document_sha256,page:region?.page});
    setDrafts(old=>({...old,[code]:{...value(code,items),[field]:text}}));onEdit(code);setMessage('');
  }
  function changeChannel(channel:'mini'|'wechat',checked:boolean){
    auditChange('table.channel',channel==='mini'?mini:wechat,checked,{channel:channel==='mini'?'mini_program':'wechat_shop'});
    // Preserve displayed values before revoking the former confirmation.
    setDrafts(Object.fromEntries([...candidates].map(([code,items])=>[code,value(code,items)])));
    if(channel==='mini')setMini(checked);else setWechat(checked);onChannelsChange();setMessage('渠道已变更，请重新批量确认');
  }
  async function confirm(){
    setBusy(true);
    try{await flushAudit();await auditEvent('ui.requested',{action:'table.confirm',phase:'requested'});
      if(!ready.length)throw new Error('请先补齐名称、规格、明确价格，并至少选择一个渠道');
      await onConfirm(ready);
    setMessage(`已批量确认 ${ready.length} 款${eligible.length>ready.length?`；另有 ${eligible.length-ready.length} 款信息不完整，仍待处理`:''}。请提交下方标准版本。`);}
    catch(e){await auditEvent('ui.failed',{action:'table.confirm',phase:'failed',error:e instanceof Error?e.message:'批量确认失败'}).catch(()=>{});
      setMessage(e instanceof Error?e.message:'批量确认失败，请重试');}finally{setBusy(false);}
  }
  return <div className="bulk-review">
    <p>直接查看和修改整表，无需逐个打开详情。缺失或冲突字段留空，补齐后可再次批量确认；已排除的款号保持排除。</p>
    <fieldset disabled={disabled||busy}><legend>批量确认适用渠道</legend>
      <label><input type="checkbox" checked={mini} onChange={e=>changeChannel('mini',e.target.checked)}/>小程序</label>{' '}
      <label><input type="checkbox" checked={wechat} onChange={e=>changeChannel('wechat',e.target.checked)}/>微信小店</label>
    </fieldset>
    <div className="bulk-table"><table><thead><tr><th>款号</th><th>名称／规格</th><th>标准价（元）</th><th>状态／原文</th></tr></thead>
      <tbody>{[...groups].flatMap(([key,entries])=>[
        <tr className="bulk-page" key={key}><th colSpan={4}>PDF 第 {entries[0][1][0]?.regions[0]?.page} 页 · {entries.length} 款{new Set([...candidates.values()].flatMap(items=>items.flatMap(c=>c.regions.map(r=>r.document_sha256)))).size>1?` · 文件 ${key.slice(0,8)}…`:''}</th></tr>,
        ...entries.map(([code,items])=>{const d=value(code,items),decision=decisions[code],excluded=decision?.kind==='exclude';
        return <tr key={code}><td><b>{code}</b></td><td>
          <input aria-label={`${code} 名称`} value={d.name} disabled={excluded||disabled||busy} placeholder="补充商品名称" onChange={e=>edit(code,items,'name',e.target.value)}/>
          <input aria-label={`${code} 规格`} value={d.specification} disabled={excluded||disabled||busy} placeholder="补充规格／版本" onChange={e=>edit(code,items,'specification',e.target.value)}/>
        </td><td><input aria-label={`${code} 标准价`} value={d.amount} disabled={excluded||disabled||busy} placeholder="缺失／冲突" onChange={e=>edit(code,items,'amount',e.target.value)}/></td>
        <td><span>{excluded?'已排除':decision?.kind==='include'?'已确认':row(code,items)?'待确认':'需补充'}</span>
          <button className="quiet" disabled={disabled||busy} onClick={()=>onSource(items[0])}>查看原文 {code}</button>
        </td></tr>;})])}</tbody></table></div>
    <button disabled={disabled||busy||!candidates.size} onClick={()=>void confirm()}>一键确认全部（{ready.length} 款完整记录）</button>
    {message&&<p className="inline-message" role="status">{message}</p>}
  </div>;
}
