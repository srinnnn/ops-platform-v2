import React, {useLayoutEffect, useRef, useState} from 'react';
import {ApiError} from '../api/core';
import type {AnfPreview, AnfScope} from '../api/anfReview';
import {checkBrowserPreview, compareBrowserProducts, type BrowserComparison} from '../api/anfBrowserComparison';
import './AnfBrowserComparison.css';

type Props = {
  scope: AnfScope; preview: AnfPreview; activityId: string; busy: boolean; suspended: boolean;
  onRunning: (running: boolean) => void; onDenied: (cause: unknown) => void;
};
type State = {progress: string} | {error: string} | {result: BrowserComparison};

const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('');
const pluginMissing = '未连接到最新版插件。请安装或更新插件，刷新中台和先锋页面后重试。';
const timeout = '读取活动商品超时。请确认先锋仍已登录，重新打开活动详情后再核对。';
const pluginText = (message: unknown) => typeof message === 'string' && message.trim() &&
  message.length <= 128 && !/[\u0000-\u001f\u007f]/.test(message) ? message : '';

function collectProducts(brand: 'ANF' | 'HCO', activityId: string, binding: ReturnType<typeof checkBrowserPreview>, signal: AbortSignal,
  progress: (message: string) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const origin = window.location.origin;
    const ping = requestId();
    let collection: string | undefined;
    let deadline: number;
    let timer = window.setTimeout(() => fail(pluginMissing), 4000);
    function cleanup() {
      window.clearTimeout(timer);
      window.clearTimeout(deadline);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', abort);
    }
    function cancel() {
      cleanup();
      if (collection) window.postMessage({type: 'OPS_ANF_CANCEL_V1', requestId: collection}, origin);
    }
    function abort() { cancel(); reject(signal.reason); }
    function timedOut() { cancel(); reject(new Error(timeout)); }
    function fail(message: string) { cleanup(); reject(new Error(message)); }
    function idleTimer() {
      window.clearTimeout(timer);
      timer = window.setTimeout(timedOut, 90000);
    }
    function receive(event: MessageEvent) {
      if (event.source !== window || event.origin !== origin || signal.aborted) return;
      const message = event.data;
      if (!message || typeof message !== 'object') return;
      if (!collection) {
        if (message.type !== 'OPS_ANF_READY_V1' || message.requestId !== ping) return;
        if (message.version !== '0.1.0' && message.version !== '1.0.0') return fail(pluginMissing);
        const unified = message.version === '1.0.0';
        if (unified && (typeof message.extensionId !== 'string' || !/^[a-p]{32}$/.test(message.extensionId))) return fail(pluginMissing);
        const destination = unified ? {type:'OPS_ANF_COLLECT_V2', extensionId:message.extensionId} : {type:'OPS_ANF_COLLECT_V1'};
        collection = requestId();
        idleTimer();
        deadline = window.setTimeout(timedOut, 15 * 60000);
        progress('正在从先锋读取活动商品，请保持两个页面打开。');
        window.postMessage({...destination, requestId: collection, brand, activityId, ...binding}, origin);
        return;
      }
      if (message.requestId !== collection) return;
      if (message.type === 'OPS_ANF_PROGRESS_V1' && pluginText(message.message)) {
        idleTimer();
        progress(message.message);
      } else if (message.type === 'OPS_ANF_RESULT_V1') {
        if (message.ok !== true) return fail(pluginText(message.message) || '未能读取商品。请重新打开先锋活动详情后再试。');
        cleanup();
        resolve(message.capture);
      }
    }
    window.addEventListener('message', receive);
    signal.addEventListener('abort', abort, {once: true});
    window.postMessage({type: 'OPS_ANF_PING_V1', requestId: ping}, origin);
  });
}

function errorMessage(cause: unknown) {
  if (cause instanceof ApiError) {
    switch (cause.code) {
      case 'BROWSER_CAPTURE_MISMATCH': return '店铺或活动编号不一致。请在先锋打开本次活动，再核对商品。';
      case 'BROWSER_CAPTURE_INCOMPLETE':
      case 'INVALID_BROWSER_CAPTURE': return '活动商品未读全或内容已变化。请重新打开活动详情后再核对。';
      case 'PREPARATION_ALREADY_FROZEN': return '这份原表已用于正式任务。请查看原任务或重新读取原表。';
      case 'PREVIEW_BINDING_MISMATCH':
      case 'ORIGINAL_RECEIPT_REQUIRED': return '原表预览已失效，请重新读取原表并核对范围。';
      case 'BROWSER_CAPTURE_TOO_LARGE': return '活动商品超出插件的核对上限，无法核对这次活动。';
      case 'BROWSER_COMPARISON_TOO_LARGE': return '商品差异过多，请减少本次选中的工作表，分次核对。';
      case 'INVALID_RESPONSE': return '未能核实商品差异，请重新核对。';
    }
    if (cause.status === 401 || cause.status === 403) return '当前登录或权限已失效，请重新登录并确认应用权限。';
    if (cause.status === 404) return '未找到本次核对所需的原表或服务，请重新读取原表，仍有问题请联系管理员。';
  } else if (cause instanceof Error && cause.name === 'Error') return cause.message;
  return '商品核对未完成，原表预览已保留。请检查网络后重试。';
}

export default function AnfBrowserComparison(props: Props) {
  const {scope, preview, activityId} = props;
  const key = JSON.stringify([scope, preview.preparation?.task_id, preview.preview_sha256, activityId]);
  return <ComparisonSession key={key} {...props}/>;
}

function ComparisonSession({scope, preview, activityId, busy, suspended, onRunning, onDenied}: Props) {
  const [state, setState] = useState<State>();
  const active = useRef<AbortController | null>(null);
  const permission = useRef<Promise<void> | null>(null);
  const validActivity = /^P[0-9]{1,79}$/.test(activityId);
  const running = state && 'progress' in state;
  useLayoutEffect(() => {
    function stop() {
      if (!active.current) return;
      active.current.abort();
      active.current = null;
      onRunning(false);
    }
    function clear() { stop(); setState(undefined); }
    function checkOtherTab() {
      try { checkBrowserPreview(scope, preview, activityId); }
      catch { clear(); }
    }
    window.addEventListener('portal-auth-expired', clear);
    window.addEventListener('pagehide', clear);
    window.addEventListener('storage', checkOtherTab);
    return () => {
      window.removeEventListener('portal-auth-expired', clear);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('storage', checkOtherTab);
      stop();
    };
  }, [onRunning]);
  useLayoutEffect(() => {
    if (!suspended) return;
    let resume!: () => void;
    permission.current = new Promise(resolve => { resume = resolve; });
    return () => { permission.current = null; resume(); };
  }, [suspended]);

  async function compare() {
    if (busy || suspended || !validActivity || active.current) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    onRunning(true);
    const progress = (message: string) => setState({progress: message});
    progress('正在连接浏览器插件…');
    try {
      const binding = checkBrowserPreview(scope, preview, activityId);
      const capture = await collectProducts(preview.scope.brand, activityId, binding, signal, progress);
      // Returning from the Pioneer tab may trigger the workspace's permission check.
      while (permission.current) await permission.current;
      signal.throwIfAborted();
      progress('已读取活动商品，正在与本次原表核对…');
      const result = await compareBrowserProducts(scope, preview, activityId, capture, signal);
      if (!signal.aborted) setState({result});
    } catch (cause) {
      if (!signal.aborted) {
        setState({error: errorMessage(cause)});
        if (cause instanceof ApiError && [401, 403].includes(cause.status)) onDenied(cause);
      }
    } finally {
      if (!signal.aborted) {
        active.current = null;
        onRunning(false);
      }
    }
  }

  return <section className="anf-browser-comparison" aria-label="浏览器商品核对">
    <h4>浏览器商品核对</h4>
    <p>立即核对商品编号，无需选择电脑。标签不核对，不生成正式结果，也不发送通知。</p>
    <p>用同一个 Chrome 用户在新标签页登录
      <a href="https://pioneer.baozun.com/marketing/promotion/list" target="_blank" rel="noopener noreferrer">先锋促销列表</a>，
      选择{preview.scope.brand}微信小程序旗舰店，查询{validActivity ? <strong> {activityId} </strong> : '活动编号'}并点“查看”。
      只保留一个对应的活动详情页，再回到这里核对。</p>
    <p>插件会自动打开商品范围预览并翻页。请保持两个页面打开，期间不要切换店铺或手动翻页。</p>
    <div className="anf-browser-actions">
      <button type="button" className="dw-button" disabled={busy || suspended || !validActivity || running}
        onClick={() => void compare()}>用浏览器插件核对商品</button>
      <a href="/downloads" target="_blank" rel="noopener noreferrer">下载浏览器插件</a>
    </div>
    {!validActivity && <p>请填写以 P 开头的活动编号，再核对原表范围。</p>}
    {!state && <p>首次安装后，请刷新中台和先锋页面。</p>}
    {state && 'progress' in state && <p role="status">{state.progress}</p>}
    {state && 'error' in state && <p role="alert">{state.error}</p>}
    {state && 'result' in state && <ComparisonResult result={state.result} activityId={activityId}/>}
  </section>;
}

function ComparisonResult({result, activityId}: {result: BrowserComparison; activityId: string}) {
  const mismatches = result.sheets.filter(sheet => sheet.status === 'MISMATCH').length;
  return <>
    <p role="status"><strong>{activityId} · {mismatches ? mismatches + ' 张工作表存在商品差异' : '商品编号一致'}</strong>
      {' '}活动共 {result.total} 条记录，去重后 {result.sheets[0].backend_unique_count} 件商品。标签未核对，不作为正式复查结果。</p>
    {result.sheets.map(sheet => <div key={sheet.sheet_name}>
      <p><strong>{sheet.sheet_name}</strong> · 原表去重后 {sheet.file_unique_count} 件，与活动相同 {sheet.matched_count} 件</p>
      <Differences label="原表有，活动缺少" items={sheet.missing_in_activity}/>
      <Differences label="活动有，原表没有" items={sheet.extra_in_activity}/>
    </div>)}
  </>;
}

function Differences({label, items}: {label: string; items: string[]}) {
  const count = label + ' ' + items.length + ' 件';
  if (!items.length) return <p>{count}</p>;
  return <details><summary>{count}，查看全部编号</summary>
    <div className="anf-browser-codes" tabIndex={0} role="region" aria-label={label}>{items.join('\n')}</div>
  </details>;
}
