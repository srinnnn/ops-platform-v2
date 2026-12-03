import React from 'react';
export type Timing={executionMs:number|null;deliveryMs:number|null};
export function formatDuration(ms:unknown){
  if(typeof ms!=='number'||!Number.isFinite(ms)||ms<0)return '暂无耗时数据';
  if(ms<1000)return ms===0?'0 秒':'不足 1 秒';
  const seconds=Math.floor(ms/1000),minutes=Math.floor(seconds/60);
  return (minutes>=60?Math.floor(minutes/60)+' 小时 ':'')+(minutes?minutes%60+' 分 ':'')+seconds%60+' 秒';
}
export function TaskTiming({timing}:{timing?:Timing}){
  return <dl><dt>执行耗时</dt><dd>{formatDuration(timing?.executionMs)}</dd><dt>交付用时</dt><dd>{formatDuration(timing?.deliveryMs)}</dd></dl>;
}
