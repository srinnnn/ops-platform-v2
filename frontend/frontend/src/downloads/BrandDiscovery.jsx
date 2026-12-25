import React from 'react';
import {useReducedMotion} from 'motion/react';
import BrandLogo from '../ui/BrandLogo.jsx';
import UiIcon from '../ui/UiIcon.jsx';
import useLinkedLogoLoop from './useLinkedLogoLoop.js';
import './BrandDiscovery.css';

// Independently implemented from the Logo Loop / infinite marquee design pattern.
// Each segment fills the stage; pointer-active copies are excluded from keyboard/AT order.
function LogoLane({brands,onSelect,compact,stationary}) {
  if(!brands.length)return null;
  const repeats=compact ? 1 : Math.max(1,Math.ceil(8/brands.length));
  return <div className="brand-loop-lane" style={{'--brand-lane-size':brands.length}}>
    <div className="brand-loop-track">
      {(stationary ? [0] : [-1,0,1]).map(copy=><div className="brand-loop-segment" key={copy} data-copy={copy!==0} aria-hidden={copy!==0 ? true : undefined}>
        {Array.from({length:repeats},(_,repeat)=>brands.map(brand=>{
          const duplicate=copy!==0 || repeat>0;
          const count=brand.tools.filter(t=>t.latest).length;
          return <button key={`${repeat}-${brand.code}`} type="button" className="brand-loop-item" data-copy={duplicate} data-brand-code={brand.code} draggable={false}
            aria-hidden={duplicate ? true : undefined} tabIndex={duplicate ? -1 : 0}
            aria-label={`查看${brand.name}工具包`} onClick={()=>onSelect(brand.code)}>
            <span className="brand-loop-mark"><BrandLogo code={brand.code} name={brand.name} layout={compact ? 'wall' : 'preview'} label={`${brand.name} Logo`}/></span>
            <span className="brand-loop-name">{brand.name}</span>
            <span className="brand-loop-entry" aria-hidden="true"><UiIcon name="arrow"/></span>
            {count>0 && <span className="brand-loop-count">{count} 个工具</span>}
          </button>;
        }))}
      </div>)}
    </div>
  </div>;
}

export default function BrandDiscovery({catalog=[],onSelect,compact=false}) {
  const reduced=useReducedMotion();
  const [paused,setPaused]=React.useState(false);
  const brands=[...new Map(catalog.map(brand=>[brand.code,brand])).values()];
  const split=Math.ceil(brands.length/2);
  const stationary=compact && brands.length < 8;
  const {root,handlers}=useLinkedLogoLoop(reduced || paused || stationary,brands.map(brand=>brand.code).join('|'));
  if (!brands.length) return <p role="status">暂无可展示的品牌。</p>;
  return <section className={compact ? 'download-discovery space-brand-wall' : 'download-discovery'} aria-labelledby="discovery-title">
    {!compact && <div className="discovery-copy"><span className="discovery-kicker"><i/> BRAND TOOL COLLECTION</span>
      <h3 id="discovery-title">好工具，<br/><span>从品牌开始。</span></h3>
      <p>选择一个品牌，找到所需工具与历史版本。</p>
      <div className="discovery-index"><span>{String(catalog.length).padStart(2,'0')}</span><div>品牌工具库<small>连接日常工作中的每一步</small></div></div>
    </div>}
    <div className="discovery-stage">
      <div className="discovery-stage-heading">{compact ? <h2 id="discovery-title">按品牌找工具</h2> : <span>探索品牌</span>}{compact ? (!reduced && !stationary && <button className="space-loop-pause" type="button" onClick={()=>setPaused(value=>!value)}>{paused ? '继续轮播' : '暂停轮播'}</button>) : <span className="discovery-drag-hint">左右拖动 · 双行反向联动</span>}</div>
      <div className="brand-loop" data-stationary={stationary} ref={stationary ? undefined : root} {...(stationary ? {} : handlers)} role="group" aria-label={stationary ? '品牌巡览' : '可联动拖动的品牌巡览'}>
        <LogoLane brands={brands.slice(0,split)} onSelect={onSelect} compact={compact} stationary={stationary}/>
        <LogoLane brands={brands.slice(split)} onSelect={onSelect} compact={compact} stationary={stationary}/>
      </div>
      {!compact && <div className="discovery-stage-footer"><span><i/> 点击品牌查看工具包</span><span>BRANDS / {String(catalog.length).padStart(2,'0')}</span></div>}
    </div>
  </section>;
}
