import React, {useEffect,useId,useRef,useState} from 'react';
import BrandLogo from './BrandLogo.jsx';
import FloatingPanel from './FloatingPanel.jsx';
import './BrandPreview.css';

export default function BrandPreview({brand,children,as:Tag='span',className=''}) {
  const [open,setOpen]=useState(false);
  const anchorRef=useRef(null);
  const timer=useRef(null);
  const id=useId();
  const composite=['SWS_COACH','AMORE'].includes(brand.code);
  const cancel=()=>clearTimeout(timer.current);
  const show=()=>{cancel();setOpen(true);};
  const hide=()=>{cancel();setOpen(false);};
  const leave=()=>{cancel();timer.current=setTimeout(()=>setOpen(false),120);};
  useEffect(()=>()=>clearTimeout(timer.current),[]);
  if(!composite)return <Tag className={className}>{children}</Tag>;
  return <>
    <Tag ref={anchorRef} className={`brand-preview ${className}`} tabIndex={0} aria-describedby={open ? id : undefined}
      onMouseEnter={show} onMouseLeave={leave} onFocus={show} onBlur={leave} onClick={show}>{children}</Tag>
    <FloatingPanel open={open} anchorRef={anchorRef} onClose={hide} role="tooltip" label="完整品牌信息" id={id}
      autoFocus={false} minWidth={380} onMouseEnter={cancel} onMouseLeave={leave}>
      <div className="brand-preview-details floating-panel-scroll"><strong>{brand.name}</strong><BrandLogo code={brand.code} layout="download" label={`${brand.name} 完整 Logo`}/></div>
    </FloatingPanel>
  </>;
}
