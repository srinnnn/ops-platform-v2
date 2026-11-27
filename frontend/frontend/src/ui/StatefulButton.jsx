// Adapted from Aceternity UI's Stateful Button for controlled, real request states.
import React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import './shared-ui.css';

export default function StatefulButton({ busy = false, loadingLabel = '处理中…', icon, children, className = '', disabled, ...props }) {
  const reduceMotion = useReducedMotion();
  return <motion.button type="button" {...props} className={`stateful-button ${className}`} disabled={disabled || busy} aria-busy={busy} whileTap={reduceMotion ? undefined : { scale: .97 }}>
    <span className="stateful-button-icon" aria-hidden="true"><AnimatePresence initial={false} mode="wait">
      <motion.span key={busy ? 'loading' : 'idle'} initial={{ opacity: 0, scale: .7 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: .7 }} transition={{ duration: reduceMotion ? 0 : .12 }}>
        {busy ? <svg className="stateful-spinner" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" opacity=".2" /><path d="M12 3a9 9 0 0 1 9 9" /></svg> : icon}
      </motion.span>
    </AnimatePresence></span><span>{busy ? loadingLabel : children}</span>
  </motion.button>;
}
