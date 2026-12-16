import { useEffect, useRef, useState } from 'react';
import {readReviewCollection} from '../api/reviewCollections';
import {canLaunchManually} from './reviewStartStatus';
import {EmployeeReviewProgress} from './EmployeeReviewProgress';
import { Link } from 'react-router-dom';
import { ApiError, coreRequest } from '../api/core';
import { csrfValue } from '../api/http.js';
import { brandName, type Brand } from './catalog';
import { pilotAppName, pilotTaskPath, type PilotHandoff } from './pilotHandoff';

function handoffError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'REVIEW_START_CONFLICT') return '本次任务已登记自动执行，无需再次授权。请查看原任务进度。';
    if (error.code === 'REVIEW_TASK_NOT_QUEUED') return '任务已被领取、正在执行或已结束。请返回查看当前进度。';
    if (error.code === 'REVIEW_CLOSURE_TRUST_UNAVAILABLE') return '本品牌的本机授权暂不可用。请返回任务查看进度。';
    if (error.status === 404) return '本机接续暂不可用。请返回任务查看进度。';
    if (error.status === 403) return '当前账号无法授权这笔复核任务。请核对账号和品牌权限。';
    return error.message;
  }
  return '授权尚未确认。请返回任务查看进度。';
}

export default function PilotHandoffPage({ handoff, actorId }: { actorId?:string; handoff: PilotHandoff | null }) {
  const brandId = handoff?.brand_id;
  const [brand, setBrand] = useState<Brand | null>(null);
  const [busy, setBusy] = useState(false);
  const [granted, setGranted] = useState(0);
  const review=actorId && handoff?.application_id==='p4-anf-hco-review';
  const [error, setError] = useState('');
  const approved = useRef(false);
  const [viewProgress,setViewProgress]=useState(false);
  const showProgress=review && (granted>0 || viewProgress);

  useEffect(() => {
    if (!brandId) return;
    const controller = new AbortController();
    coreRequest<Brand>('/brands/' + encodeURIComponent(brandId), { signal: controller.signal })
      .then(async value => {
        if (controller.signal.aborted) return;
        if (!value || value.brand_id !== brandId || value.status !== 'ACTIVE' || !brandName(value)) throw Error('品牌目录未能核对。');
        if (review && actorId && handoff) {
          const task=await readReviewCollection({actorId,brandId,view:'employee'},handoff.task_id,controller.signal);
          if(controller.signal.aborted)return;
          setViewProgress(!canLaunchManually(task));
        }
        setBrand(value);
      })
      .catch(error => {
        if (!controller.signal.aborted) setError(review?'暂时无法核实这笔任务的执行授权，请返回原任务核对进度。':error instanceof ApiError ? handoffError(error) : '品牌目录未能核对。');
      });
    return () => controller.abort();
  }, [brandId,review,actorId,handoff?.task_id]);

  async function authorize() {
    if (!handoff || !brand || approved.current) return;
    if (!csrfValue()) {
      setError('请重新登录后，从原任务打开本机工具。');
      return;
    }
    approved.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await coreRequest<{ expires_at: string }>('/automation/my-review-session-grants', {
        method: 'POST',
        body: handoff,
        signal: AbortSignal.timeout(15_000),
      });
      if (!result || typeof result.expires_at !== 'string' || !(Date.parse(result.expires_at) > Date.now())) {
        throw new ApiError(200, 'INVALID_RESPONSE', '', 'UNKNOWN');
      }
      setGranted(Date.parse(result.expires_at));
    } catch (error) {
      if (review && error instanceof ApiError && ['REVIEW_START_CONFLICT','REVIEW_TASK_NOT_QUEUED'].includes(error.code))
        setViewProgress(true);
      else setError(handoffError(error));
    } finally {
      setBusy(false);
    }
  }

  if (!handoff) return <section className="workbench-empty">
    <h2>打开本机复核</h2>
    <p role="alert">本机授权链接不完整，请从原任务重新打开执行程序。</p>
    <Link to="/brands">返回品牌工作台</Link>
  </section>;

  return <section className="biore-review" aria-labelledby="pilot-handoff-heading">
    <h2 id="pilot-handoff-heading">{showProgress?'本机复查进度':'授权本机执行复核'}</h2>
    {brand ? <p>{brandName(brand)} · {pilotAppName(handoff)} · 任务 {handoff.task_id}</p>
      : !error && <p role="status">正在核对品牌…</p>}
    {!showProgress && !granted && brand && <p>仅在你刚从任务页打开本机工具时确认。此次授权只用于这笔任务。</p>}
    {showProgress && actorId ? <EmployeeReviewProgress actorId={actorId} brandId={handoff.brand_id} taskId={handoff.task_id} expires={granted||undefined}/>
      : granted ? <p role="status">已授权。执行程序领取任务后，进度会更新在原任务。</p>
      : brand && !error && <button type="button" disabled={busy} onClick={() => void authorize()}>
        {busy ? '正在授权…' : '允许本机执行'}
      </button>}
    {error && <p role="alert">{error}</p>}
    {review?<Link to={'/workspace/history?brand_id='+encodeURIComponent(handoff.brand_id)}>查看执行记录</Link>
      :<Link to={pilotTaskPath(handoff)}>返回任务</Link>}
  </section>;
}
