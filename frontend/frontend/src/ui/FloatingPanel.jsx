import React, {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {AnimatePresence, motion, useReducedMotion} from 'motion/react';
import './FloatingPanel.css';

// Body portal avoids clipping, transformed card ancestors and changes to grid height.
export default function FloatingPanel({open,anchorRef,onClose,label,role='dialog',children,minWidth=360,id,autoFocus=true,onMouseEnter,onMouseLeave}) {
  const panelRef=useRef(null);
  const closeRef=useRef(onClose);
  closeRef.current=onClose;
  const [position,setPosition]=useState({left:16,top:16,width:minWidth,maxHeight:420});
  const reduceMotion=useReducedMotion();
  const generatedId=useId();
  useLayoutEffect(()=>{
    if(!open)return;
    const place=()=>{
      const rect=anchorRef.current?.getBoundingClientRect();
      if(!rect)return;
      const width=Math.min(Math.max(rect.width,minWidth),window.innerWidth-32);
      const below=window.innerHeight-rect.bottom-24;
      const above=rect.top-24;
      const flip=below<240 && above>below;
      setPosition({left:Math.max(16,Math.min(rect.left,window.innerWidth-width-16)),width,
        maxHeight:Math.max(100,Math.min(440,flip ? above : below)),
        ...(flip ? {bottom:window.innerHeight-rect.top+8} : {top:rect.bottom+8})});
    };
    place();
    window.addEventListener('resize',place);
    window.addEventListener('scroll',place,true);
    return ()=>{window.removeEventListener('resize',place);window.removeEventListener('scroll',place,true);};
  },[open,anchorRef,minWidth]);
  useEffect(()=>{
    if(!open)return;
    if(autoFocus)(panelRef.current?.querySelector('[data-autofocus]') || panelRef.current?.querySelector('a,button,input'))?.focus({preventScroll:true});
    const outside=event=>{
      if(!panelRef.current?.contains(event.target) && !anchorRef.current?.contains(event.target))closeRef.current();
    };
    const escape=event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeRef.current();if(autoFocus)anchorRef.current?.focus();}
    };
    document.addEventListener('pointerdown',outside);
    document.addEventListener('focusin',outside);
    document.addEventListener('keydown',escape);
    return ()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('focusin',outside);document.removeEventListener('keydown',escape);};
  },[open,anchorRef,autoFocus]);
  return createPortal(<AnimatePresence>{open && <motion.div ref={panelRef} id={id || generatedId} role={role} aria-label={label}
    className="floating-panel" style={position} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave} initial={reduceMotion ? false : {opacity:0,y:-8,scale:.98}}
    animate={{opacity:1,y:0,scale:1}} exit={{opacity:0,y:-5,scale:.98}} transition={{duration:reduceMotion ? 0 : .18,ease:'easeOut'}}>
    {children}
  </motion.div>}</AnimatePresence>,document.body);
}
