import { useEffect, useRef, useState } from 'react';
import { referenceId } from '../api/p4';

export default function OriginalWorkspacePage({brandId, applicationId, canCreate, taskId}: {
  brandId:string; applicationId:string; canCreate:boolean; taskId?: string | null;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [documentVersion, setDocumentVersion] = useState(0);
  useEffect(() => {
    const element = frame.current;
    const body = element?.contentDocument?.body;
    if (!element || !body) return;
    const resize = () => { element.style.height = Math.ceil(body.getBoundingClientRect().height) + 'px'; };
    const observer = new ResizeObserver(resize);
    observer.observe(body);
    resize();
    return () => observer.disconnect();
  }, [documentVersion]);
  const query = new URLSearchParams({brand_id:brandId, mode:canCreate?'operate':'view'});
  if (taskId && referenceId(taskId)) query.set('review',taskId);
  const anf = applicationId==='p4-anf-hco-review';
  const sorting = applicationId==='p3-anf-hco-new-product-sort';
  if (!anf && !sorting) query.set('workflow',applicationId==='p4-bape-price-verification'?'VERIFY':'ADJUST');
  return <iframe ref={frame} title={anf ? "活动复核工作台" : sorting ? "新品排序工作台" : "BAPE 价格工作台"} className="original-workspace-frame"
    src={'/workbench/'+(anf?'anf':sorting?'anf-sort':'bape')+'/index.html?'+query} onLoad={()=>setDocumentVersion(n=>n+1)}/>;
}
