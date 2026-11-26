import React,{useEffect,useState} from 'react';
import type {CollectionChannel,CollectionProgress} from './collection_progress';

export type TimedProgress=CollectionProgress & {updatedAt:number};
export type CollectionStage='preparing'|'collecting'|'verifying'|'saved'|'error';
const phases={identity:'确认店铺身份',catalogue:'读取商品目录',details:'读取价格与 SKU',recheck:'复核目录与店铺',done:'采集完成',error:'采集未完成'};
const units={page:'页',code:'款',product:'件商品'};
const stages={preparing:'准备采集',collecting:'读取双渠道',verifying:'比价并保存审计',saved:'核验结果已保存',error:'本次核验未完成'};

export function CollectionStatus({progress,stage,startedAt,endedAt}:{progress:Partial<Record<CollectionChannel,TimedProgress>>;
  stage:CollectionStage;startedAt:number;endedAt?:number}){
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{if(endedAt)return;const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[endedAt]);
  const seconds=Math.max(0,Math.floor(((endedAt||now)-startedAt)/1000));
  return <div className="collection-status" aria-label="后台采集进度">
    <div className="collection-heading" role="status"><strong>{stages[stage]}</strong><span>已用时 {Math.floor(seconds/60)} 分 {seconds%60} 秒</span></div>
    <ol className="collection-steps" aria-label="核验步骤">{(['preparing','collecting','verifying','saved'] as const).map((s,i)=>
      <li key={s} className={stage===s?'current':stage!=='error'&&i<['preparing','collecting','verifying','saved'].indexOf(stage)?'finished':''} aria-current={stage===s?'step':undefined}>{stages[s]}</li>)}</ol>
    {(['mini_program','wechat_shop'] as const).map(channel=>{
      const p=progress[channel],terminal=p?.phase==='done'||p?.phase==='error';
      const interrupted=stage==='error'&&!terminal;
      const known=p?.total!==undefined&&p.total>0;
      const stale=stage==='collecting'&&!terminal&&p&&now-p.updatedAt>=15000;
      const label=channel==='mini_program'?'小程序':'微信小店';
      return <div key={channel} className={`collection-channel ${interrupted?'error':p?.phase||'waiting'}`}>
        <div className="collection-heading"><strong>{label}</strong><span>{interrupted?'本次读取未完成':p?phases[p.phase]:'等待开始'}</span></div>
        <progress aria-label={`${label}当前阶段进度`} max={known?p!.total:1}
          value={terminal?(p?.phase==='done'?1:undefined):known?p!.completed:undefined}/>
        <p>{p?.unit&&p.completed!==undefined?`${p.completed}${p.total===undefined?'':` / ${p.total}`} ${units[p.unit]}${terminal?'':'（当前阶段）'}`:terminal?(p?.phase==='done'?'已收到完整采集回执':'请处理异常后重新读取'):'等待后台响应…'}</p>
        {p?.error&&<p className="batch-warning">{p.error}</p>}
        {interrupted&&<p className="batch-warning">请处理上方错误后重新读取。</p>}
        {stale&&<small>后台已 {Math.floor((now-p.updatedAt)/1000)} 秒未返回新的进度，正在等待响应；请保持商品页打开。</small>}
      </div>;
    })}
    <small>数量表示当前读取阶段；采集完成后仍需比价并收到本机保存回执。微信小店需扫描目录中全部商品的 SKU，商品件数不等于本期款数。</small>
  </div>;
}
