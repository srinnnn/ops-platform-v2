import React, { useRef, useState } from 'react';
import { useAuth } from './AuthProvider.jsx';
import HeroPage from '../pages/HeroPage.jsx';
import baozunLogo from '../assets/baozun-rsc.png';
import '../layout/space.css';

/** @param {{beforeLogin?: () => void}} [props] */
export default function LoginPage({ beforeLogin } = {}) {
  const { login, refresh, status, error, logoutNotice } = useAuth();
  const [loading, setLoading] = useState(false);
  const [localError, setLocalError] = useState('');
  const running = useRef(false);
  const submit = async () => {
    if (running.current) return;
    running.current = true;
    setLoading(true); setLocalError('');
    try {
      beforeLogin?.();
      if (await login() === false) { running.current = false; setLoading(false); }
    }
    catch { running.current = false; setLoading(false); setLocalError('无法打开公司登录，请重试。'); }
  };
  return <div className="space-shell space-login" data-surface="welcome">
    <a className="space-login-logo" href="/welcome" aria-label="宝尊RSC一组，返回首页"><img src={baozunLogo} alt=""/></a>
    <main className="space-main">
      <HeroPage onEnter={submit} animateEntry={false}
        actionDisabled={loading || status === 'booting'}
        actionLabel={loading ? '正在前往公司登录…' : status === 'booting' ? '正在确认登录状态…' : '公司统一登录'}
        description="使用公司账号登录，开启品牌工作空间。">
        <div className="space-login-status" aria-live="polite">
          {(localError || error) && <p className="login-error" role="alert">{localError || error}</p>}
          {logoutNotice && <p role="status">{logoutNotice}</p>}
          {status === 'error' && <button type="button" disabled={loading} onClick={refresh}>重新检查登录服务</button>}
        </div>
      </HeroPage>
    </main>
  </div>;
}
