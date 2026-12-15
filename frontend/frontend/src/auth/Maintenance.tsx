import React, {createContext, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {keepDialogTabFocus} from '../ui/dialogFocus';
import '../workspace/feedback.css';

export type ScopeResult = false | {signal: AbortSignal; apply: () => void};
type ScopeCheck = (signal: AbortSignal) => Promise<ScopeResult>;
export const MaintenanceContext = createContext<{active: boolean; checks: Set<ScopeCheck>} | null>(null);

export function MaintenanceDialog({onCheck}: {onCheck: () => Promise<boolean>}) {
  const element = useRef<HTMLDialogElement>(null);
  const [attempts, setAttempts] = useState(0);
  const [checking, setChecking] = useState(false);
  useLayoutEffect(() => {
    const dialog = element.current!;
    // Native close requests are not always cancelable before a user gesture.
    dialog.setAttribute('closedby', 'none');
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  useEffect(() => {
    if (checking) {
      void onCheck().then(recovered => {
        if (!recovered) {
          setAttempts(count => count + 1);
          setChecking(false);
        }
      });
      return;
    }
    const delay = Math.min(30000, 5000 * 2 ** attempts);
    const timer = window.setTimeout(() => setChecking(true), delay);
    return () => window.clearTimeout(timer);
  }, [attempts, checking, onCheck]);

  return <dialog ref={element} className="feedback-dialog maintenance-dialog" aria-labelledby="maintenance-title"
    aria-describedby="maintenance-message" onCancel={event => event.preventDefault()} onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      } else keepDialogTabFocus(event);
    }}>
    <header><h2 id="maintenance-title">系统维护</h2></header>
    <div className="feedback-dialog-body">
      <div id="maintenance-message">系统正在维护，请勿重复提交。恢复后将自动返回。</div>
      <div role="status">{checking ? '正在检查是否恢复…' : attempts ? '暂未确认恢复，稍后会自动检查。' : '系统将自动检查恢复情况。'}</div>
      <button type="button" className="feedback-button" data-primary="" aria-disabled={checking}
        onClick={() => setChecking(true)}>检查是否恢复</button>
    </div>
  </dialog>;
}
