import {useEffect,useRef} from 'react';

const wrap=(value,period)=>((value%period)+period)%period;

// 手动拖拽和惯性使用反向位移，被拖动行跟随指针，另一行向相反方向移动。
export default function useLinkedLogoLoop(reduced,key) {
  const root=useRef(null);
  const tracks=useRef([]);
  const periods=useRef([]);
  const phases=useRef([]);
  const painted=useRef([]);
  const focusedX=useRef([]);
  const offset=useRef(0);
  const drag=useRef(null);
  const velocity=useRef(0);
  const hover=useRef(false);
  const keyboard=useRef(false);
  const suppress=useRef(false);
  const resetClick=useRef(null);
  const paint=()=>tracks.current.forEach((track,i)=>{
    const period=periods.current[i];
    if(period>0){
      const x=keyboard.current && focusedX.current[i]!==undefined ? focusedX.current[i] : -period+wrap((phases.current[i] || 0)+offset.current*(i%2 ? -1 : 1),period);
      painted.current[i]=x;track.style.transform=`translate3d(${x}px,0,0)`;
    }
  });
  useEffect(()=>{
    const element=root.current;
    if(!element)return;
    const measure=()=>{
      tracks.current=[...element.querySelectorAll('.brand-loop-track')];
      periods.current=tracks.current.map(track=>track.querySelector('.brand-loop-segment').offsetWidth);
      paint();element.dataset.ready='true';
    };
    measure();
    const observer=typeof ResizeObserver!=='undefined' ? new ResizeObserver(measure) : null;
    tracks.current.forEach(track=>observer?.observe(track.querySelector('.brand-loop-segment')));
    window.addEventListener('resize',measure);
    let frame,last;
    const tick=time=>{
      const dt=last===undefined ? 0 : Math.min(64,time-last);last=time;
      if(!drag.current?.moved && !keyboard.current && !reduced){
        if(!hover.current && !drag.current)phases.current=tracks.current.map((_,i)=>(phases.current[i] || 0)+(i%2 ? 1 : -1)*dt*.032);
        if(Math.abs(velocity.current)>8){offset.current+=velocity.current*dt/1000;velocity.current*=Math.exp(-dt/180);}else velocity.current=0;
        paint();
      }
      frame=requestAnimationFrame(tick);
    };
    if(!reduced)frame=requestAnimationFrame(tick);
    return ()=>{cancelAnimationFrame(frame);observer?.disconnect();window.removeEventListener('resize',measure);clearTimeout(resetClick.current);};
  },[reduced,key]);
  const pointerDown=event=>{
    if(event.button!==0 || event.isPrimary===false)return;
    keyboard.current=false;focusedX.current=[];
    velocity.current=0;suppress.current=false;clearTimeout(resetClick.current);
    const lane=event.target.closest('.brand-loop-lane');
    const row=[...root.current.querySelectorAll('.brand-loop-lane')].indexOf(lane);
    const direction=row>0 && row%2 ? -1 : 1;
    drag.current={direction,id:event.pointerId,x:event.clientX,y:event.clientY,offset:offset.current,lastX:event.clientX,time:performance.now(),speed:0,moved:false};
  };
  const pointerMove=event=>{
    const state=drag.current;if(!state || state.id!==event.pointerId)return;
    const dx=event.clientX-state.x;
    if(!state.moved){
      if(Math.abs(dx)<6 || Math.abs(dx)<Math.abs(event.clientY-state.y))return;
      state.moved=true;root.current.setPointerCapture?.(event.pointerId);root.current.dataset.dragging='true';
    }
    event.preventDefault();offset.current=state.offset+dx*state.direction;
    const now=performance.now(),elapsed=Math.max(8,now-state.time);
    state.speed=state.speed*.25+(event.clientX-state.lastX)/elapsed*750*state.direction;
    state.lastX=event.clientX;state.time=now;suppress.current=true;paint();
  };
  const pointerEnd=event=>{
    const state=drag.current;if(!state || state.id!==event.pointerId)return;
    drag.current=null;delete root.current.dataset.dragging;
    if(root.current.hasPointerCapture?.(event.pointerId))root.current.releasePointerCapture(event.pointerId);
    velocity.current=state.moved && event.type==='pointerup' && !reduced && performance.now()-state.time<100 ? Math.max(-1400,Math.min(1400,state.speed)) : 0;
    resetClick.current=setTimeout(()=>{suppress.current=false;},0);
  };
  const focus=event=>{
    keyboard.current=event.target.matches(':focus-visible');
    if(!keyboard.current)return;
    velocity.current=0;
    const lane=event.target.closest('.brand-loop-lane');if(!lane)return;
    // Align the actual focused copy, even after arbitrarily many loop turns.
    const index=[...root.current.querySelectorAll('.brand-loop-lane')].indexOf(lane);
    const button=event.target.getBoundingClientRect(),bounds=lane.getBoundingClientRect();
    const delta=button.left<bounds.left+12 ? bounds.left+12-button.left : button.right>bounds.right-12 ? bounds.right-12-button.right : 0;
    if(delta){focusedX.current[index]=(painted.current[index] || -periods.current[index])+delta;phases.current[index]=(phases.current[index] || 0)+delta;paint();}
  };
  return {root,handlers:{onPointerDown:pointerDown,onPointerMove:pointerMove,onPointerUp:pointerEnd,onPointerCancel:pointerEnd,onLostPointerCapture:event=>{if(event.target===root.current)pointerEnd(event);},
    onPointerEnter:event=>{if(event.pointerType!=='touch')hover.current=true;},onPointerLeave:()=>{hover.current=false;},
    onFocusCapture:focus,onBlurCapture:event=>{if(!event.currentTarget.contains(event.relatedTarget)){keyboard.current=false;focusedX.current=[];}},
    onDragStart:event=>event.preventDefault(),onClickCapture:event=>{if(suppress.current && event.detail!==0){event.preventDefault();event.stopPropagation();}},
    onKeyDown:event=>{
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      const buttons=[...root.current.querySelectorAll('.brand-loop-item[data-copy="false"]')];
      const index=buttons.indexOf(document.activeElement);if(index<0)return;
      event.preventDefault();const next=event.key==='Home' ? 0 : event.key==='End' ? buttons.length-1 : Math.max(0,Math.min(buttons.length-1,index+(event.key==='ArrowRight' ? 1 : -1)));
      buttons[next]?.focus({preventScroll:true});
    }}};
}
