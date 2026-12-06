import React, {useEffect, useId, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import BrandLogo from './BrandLogo.jsx';
import './brand-select.css';

export type BrandOption = {value:string; label:string; name?:string; disabled?:boolean};
type Props = {id?:string; value:string; options:BrandOption[]; onChange:(value:string)=>void; disabled?:boolean; 'aria-label':string};

export default function BrandSelect({id,value,options,onChange,disabled,'aria-label':label}:Props) {
  const uid=useId(), listId=uid+'-brands';
  const trigger=useRef<HTMLButtonElement>(null), list=useRef<HTMLUListElement>(null);
  const [open,setOpen]=useState(false), [active,setActive]=useState(0);
  const [position,setPosition]=useState({left:8,top:0,width:280,maxHeight:320});
  const typed=useRef({text:'',at:0});
  const chosen=options.find(option=>option.value===value);
  function show(index=options.findIndex(option=>option.value===value)) {
    if(disabled||!options.length)return;
    const rect=trigger.current!.getBoundingClientRect();
    const width=Math.min(Math.max(rect.width,280),window.innerWidth-16);
    const below=window.innerHeight-rect.bottom-12,above=rect.top-12;
    const height=Math.min(320,Math.max(below,above));
    setPosition({left:Math.max(8,Math.min(rect.left,window.innerWidth-width-8)),top:below>=Math.min(320,above)?rect.bottom+6:Math.max(8,rect.top-height-6),width,maxHeight:height});
    setActive(index<0?0:index);setOpen(true);
  }
  function choose(index:number) {
    const option=options[index];if(!option||option.disabled)return;
    setOpen(false);onChange(option.value);trigger.current?.focus();
  }
  function move(step:number) {
    for(let count=1;count<=options.length;count++){
      const next=(active+step*count+options.length)%options.length;
      if(!options[next].disabled){setActive(next);return;}
    }
  }
  useEffect(()=>{
    if(!open)return;
    const outside=(event:PointerEvent)=>{if(!trigger.current?.contains(event.target as Node)&&!list.current?.contains(event.target as Node))setOpen(false);};
    const close=()=>setOpen(false);
    const scroll=(event:Event)=>{if(event.target!==list.current&&!list.current?.contains(event.target as Node))close();};
    document.addEventListener('pointerdown',outside);window.addEventListener('resize',close);window.addEventListener('scroll',scroll,true);
    return ()=>{document.removeEventListener('pointerdown',outside);window.removeEventListener('resize',close);window.removeEventListener('scroll',scroll,true);};
  },[open]);
  useEffect(()=>{if(disabled)setOpen(false);},[disabled]);
  useEffect(()=>{if(open)list.current?.children[active]?.scrollIntoView?.({block:'nearest'});},[active,open]);
  function artwork(option?:BrandOption) {
    return <span className="brand-select-art" aria-hidden="true">{option?.value?<BrandLogo code={undefined} label={undefined} name={option.name||option.label} layout="preview"/>:<span className="brand-select-all">▦</span>}</span>;
  }
  return <span className="brand-select">
    <button ref={trigger} id={id} type="button" className="brand-select-trigger" role="combobox" aria-label={label}
      aria-expanded={open} aria-haspopup="listbox" aria-controls={open?listId:undefined} aria-activedescendant={open?uid+'-'+active:undefined}
      disabled={disabled} onClick={()=>open?setOpen(false):show()}
      onKeyDown={event=>{
        if(event.key==='Escape'){setOpen(false);return;}
        if(event.key==='Tab'){setOpen(false);return;}
        if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();if(open)move(event.key==='ArrowDown'?1:-1);else show();return;}
        if(open&&(event.key==='Home'||event.key==='End')){event.preventDefault();setActive(event.key==='Home'?0:options.length-1);return;}
        if(event.key==='Enter'||event.key===' '){event.preventDefault();if(open)choose(active);else show();return;}
        if(event.key.length===1&&!event.ctrlKey&&!event.metaKey&&!event.altKey){
          const now=Date.now();typed.current={text:(now-typed.current.at<700?typed.current.text:'')+event.key.toLocaleLowerCase(),at:now};
          const index=options.findIndex(option=>!option.disabled&&option.label.toLocaleLowerCase().startsWith(typed.current.text));
          if(index>=0){event.preventDefault();if(open)setActive(index);else show(index);}
        }
      }}>{artwork(chosen)}<span className="brand-select-value">{chosen?.label||'选择品牌'}</span><span className="brand-select-chevron" aria-hidden="true">⌄</span></button>
    {open&&createPortal(<ul ref={list} id={listId} role="listbox" aria-label={label} className="brand-select-list" style={position}>
      {options.map((option,index)=><li id={uid+'-'+index} key={option.value} role="option" aria-selected={option.value===value} aria-disabled={option.disabled||undefined}
        className={index===active?'is-active':undefined} onMouseDown={event=>event.preventDefault()} onMouseMove={()=>setActive(index)} onClick={()=>choose(index)}>
        {artwork(option)}<span className="brand-select-option-label">{option.label}</span><span className="brand-select-check" aria-hidden="true">{option.value===value?'✓':''}</span>
      </li>)}
    </ul>,document.body)}
  </span>;
}
