// Account layout inspired by Ravi Katiyar's User Profile Dropdown on 21st.dev.
import React, { useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useAuth } from '../auth/AuthProvider.jsx';
import StatefulButton from '../ui/StatefulButton.jsx';
import './UserMenu.css';

const logoutIcon = <svg viewBox="0 0 24 24" fill="none"><path d="M9 5H5v14h4M13 8l4 4-4 4M8 12h12" /></svg>;

export default function UserMenu({ compact = false } = {}) {
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const root = useRef(null);
  const trigger = useRef(null);
  const action = useRef(null);
  const running = useRef(false);
  const id = useId();
  const reduceMotion = useReducedMotion();
  const username = user?.username || '当前用户';
  const initial = Array.from(username)[0].toUpperCase();

  useEffect(() => {
    if (!open) return;
    action.current?.focus();
    const outside = event => {
      if (!root.current?.contains(event.target) && !running.current) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  const signOut = async () => {
    if (running.current || !window.confirm('确认退出当前登录吗？')) return;
    running.current = true; setBusy(true); setError('');
    try {
      await logout();
      window.location.hash = '#/login';
    } catch (failure) {
      setError(failure.message || '退出失败，请重试');
    } finally {
      running.current = false; setBusy(false);
    }
  };
  const keyDown = event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault(); event.stopPropagation();
      if (!running.current) { setOpen(false); trigger.current?.focus(); }
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); setOpen(true); action.current?.focus();
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return <div className="account-menu" data-compact={compact || undefined} ref={root} onKeyDown={keyDown}>
    <button className={`account-trigger${open ? ' is-open' : ''}`} ref={trigger} type="button" aria-label={`账户菜单：${username}`} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} disabled={busy} onClick={() => setOpen(value => !value)}>
      <span className="account-avatar" aria-hidden="true">{initial}<i /></span>
      <span className="account-trigger-copy"><strong title={username}>{username}</strong><small>已登录</small></span>
      <svg className="account-chevron" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m6 8 4 4 4-4" /></svg>
    </button>
    <AnimatePresence>{open && <motion.div className="account-popover" id={id} role="menu" aria-label="账户操作" initial={{ opacity: 0, y: reduceMotion ? 0 : -6, scale: reduceMotion ? 1 : .98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: reduceMotion ? 0 : -4 }} transition={{ duration: reduceMotion ? 0 : .16 }}>
      <div className="account-summary" role="presentation"><span className="account-summary-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="m12 3 8 3v5c0 5-8 10-8 10S4 16 4 11V6l8-3Z" /><path d="m8.5 11.5 2.5 2.5 4.5-5" /></svg></span><div><strong title={username}>{username}</strong><span>当前登录账户</span></div></div>
      <StatefulButton ref={action} role="menuitem" className="account-logout" aria-label={busy ? '正在退出登录' : '退出登录'} onClick={signOut} busy={busy} loadingLabel="正在退出…" icon={logoutIcon}>退出登录<span aria-hidden="true">↗</span></StatefulButton>
      {error && <p className="account-error" role="alert">{error}</p>}
    </motion.div>}</AnimatePresence>
  </div>;
}
