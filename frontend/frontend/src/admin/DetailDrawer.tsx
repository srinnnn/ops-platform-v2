import {keepDialogTabFocus} from '../ui/dialogFocus';
import React, {useId,useLayoutEffect,useRef} from 'react';
import './business-operations.css';

export default function DetailDrawer({title,closeLabel,trigger,onClose,children}:{
  title:string; closeLabel:string; trigger:HTMLButtonElement; onClose:()=>void; children:React.ReactNode;
}) {
  const element = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useLayoutEffect(()=>{
    const dialog = element.current;
    if (!dialog) return;
    dialog.showModal();
    closeButton.current?.focus();
    return ()=>{
      if (dialog.open) dialog.close();
      if (trigger.isConnected) trigger.focus({preventScroll:true});
    };
  },[trigger]);

  return <dialog onKeyDown={keepDialogTabFocus} ref={element} className="business-operations-drawer" aria-labelledby={titleId}
    onCancel={event=>{event.preventDefault();event.stopPropagation();onClose();}} onClick={event=>{if(event.target===event.currentTarget)onClose();}}>
    <div className="business-operations-drawer-content">
      <header className="business-operations-heading">
        <h2 id={titleId}>{title}</h2>
        <button ref={closeButton} type="button" className="business-operations-drawer-close" aria-label={closeLabel} onClick={onClose}>×</button>
      </header>
      {children}
    </div>
  </dialog>;
}
