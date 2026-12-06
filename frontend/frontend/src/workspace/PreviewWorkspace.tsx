import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/core';
import { csrfValue } from '../api/http.js';
import { dailyBrands } from './dailyReport';

export const previewApps:Record<string,string> = {
  'p3-bape-price-adjustment':'bape-price-previews',
  'p3-anf-hco-new-product-sort':'anf-hco-sort-previews',
};
export function hasPreview(brandId:string, app:string) {
  return app === 'p3-bape-price-adjustment' ? brandId === 'b3fcfcc319ba669fae2a92780cc62601' :
    app === 'p3-anf-hco-new-product-sort' && Object.hasOwn(dailyBrands,brandId);
}
type Price = {source_row:number; sku_code:string; current_price:string; target_price:string};
type Group = {category:string; before_order:string[]; proposed_order:string[]|null};
type Issue = {category?:string; code?:string; source_row?:number; reason:string};
type Result = {status:'NEEDS_INPUT'|'PREVIEW_READY'; issues:Issue[]; rows?:Price[]; groups?:Group[]};
const reasons:Record<string,string> = {
  RULE_NOT_PUBLISHED:'该分类的排序规则尚未发布', NOT_FOUND:'采集资料中未找到该商品',
  TARGET_SKU_DUPLICATE:'调价资料中多次出现这个商品', BACKEND_PRICE_INVALID:'采集价格无效',
  BACKEND_IDENTITY_CONFLICT:'商品与规格的对应关系有冲突',
};
export default function PreviewWorkspace({brandId,applicationId,onDenied}:{brandId:string;applicationId:string;onDenied:(error:unknown)=>void}) {
  const price = applicationId === 'p3-bape-price-adjustment';
  const [file,setFile] = useState<File|null>(null);
  const [result,setResult] = useState<Result|null>(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const pending = useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function preview() {
    if (!file || pending.current || !hasPreview(brandId,applicationId)) return;
    const controller = new AbortController(); pending.current = controller;
    setBusy(true); setResult(null); setError('');
    try {
      if (!file.size || file.size > 2*1024*1024) throw new Error('请选择 2 MiB 以内、含有采集资料的 JSON 文件。');
      const csrf = csrfValue();
      if (!csrf) throw new ApiError(403,'CSRF_FAILED');
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brandId)+'/'+previewApps[applicationId],{
        method:'POST',body:file,credentials:'same-origin',redirect:'error',cache:'no-store',signal:controller.signal,
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
      });
      if (response.status===401) {
        if (!controller.signal.aborted) window.dispatchEvent(new CustomEvent('portal-auth-expired'));
        throw new ApiError(401,'UNAUTHENTICATED');
      }
      if (response.status===403) throw new ApiError(403,'PERMISSION_DENIED');
      const data = await response.json().catch(()=>null);
      if (!response.ok) {
        if (data?.error?.code==='SNAPSHOT_BRAND_MISMATCH') throw new Error('采集资料的品牌与当前工作台不一致，请重新选择文件。');
        if ([400,422].includes(response.status)) throw new Error('资料格式有误，请核对'+(price?'目标价格和商品快照':'上新日期、分类和原始排序资料')+'。');
        throw new Error('当前预览服务暂不可用，请稍后再试。');
      }
      const list = price ? data?.rows : data?.groups;
      if (!hasPreview(brandId,applicationId) || data?.brand_id!==brandId || data?.application_id!==applicationId ||
        data?.writes_performed!==0 || data?.source!=='SUPPLIED_SNAPSHOT' || !['PREVIEW_READY','NEEDS_INPUT'].includes(data.status) ||
        !Array.isArray(data.issues) || !data.issues.every((i:Issue)=>i && typeof i.reason==='string' &&
          [i.category,i.code].every(v=>v===undefined || typeof v==='string')) ||
        !Array.isArray(list) || !(price ? list.every((r:Price)=>r && Number.isSafeInteger(r.source_row) &&
          [r.sku_code,r.current_price,r.target_price].every(v=>typeof v==='string')) :
          list.every((g:Group)=>g && typeof g.category==='string' && Array.isArray(g.before_order) && g.before_order.every(v=>typeof v==='string') &&
            (g.proposed_order===null || (Array.isArray(g.proposed_order) && g.proposed_order.every(v=>typeof v==='string'))))))
        throw new Error('返回的预览与当前应用不符，请重新读取。');
      if (!controller.signal.aborted) setResult(data);
    } catch(e) {
      if (!controller.signal.aborted) { onDenied(e); setError(e instanceof TypeError?'连接中断，请重新预览。':e instanceof Error?e.message:'无法生成预览。'); }
    } finally { if (!controller.signal.aborted) {pending.current=null;setBusy(false);} }
  }
  return <section className="daily-workspace" aria-label="业务预览">
    <h3>{price?'调价预览':'新品排序预览'}</h3>
    <p>{price?'选择含目标价格和商品价格快照的资料，可逐项核对现价与目标价。':'选择含新品分类、分级和原始排序的资料，可逐组核对建议顺序。'}预览不会修改店铺。</p>
    <form onSubmit={event=>{event.preventDefault();void preview();}}><fieldset className="daily-inputs" disabled={busy}>
      <legend>采集资料</legend><label>资料文件（JSON，最多 2 MiB）<input type="file" accept=".json,application/json" required onChange={e=>{
        setFile(e.target.files?.[0] || null);setResult(null);setError('');
      }}/></label><button className="daily-primary" type="submit">生成预览</button>
    </fieldset></form>
    {busy && <p role="status">正在生成预览…</p>}{error && <p className="portal-load-error" role="alert">{error}</p>}
    {result && <section className="daily-result" aria-label="预览结果" aria-live="polite">
      <h4>{result.status==='NEEDS_INPUT'?'有项目需要核对':'预览已生成'}</h4>
      {result.issues.length>0 && <ul>{result.issues.map((issue,i)=><li key={i}>{issue.category || issue.code || '资料'} · {reasons[issue.reason] || issue.reason}</li>)}</ul>}
      {result.rows && <div className="preview-table"><table><caption>商品价格对照</caption><thead><tr><th>源行</th><th>规格编码</th><th>现价</th><th>目标价</th></tr></thead>
        <tbody>{result.rows.map((row,i)=><tr key={i}><td>{row.source_row}</td><td>{row.sku_code}</td><td>{row.current_price}</td><td>{row.target_price}</td></tr>)}</tbody></table></div>}
      {result.groups?.map(group=><details key={group.category}><summary>{group.category} · {group.proposed_order===null?'待核对':'查看排序'}</summary>
        <p>原始顺序　{group.before_order.join(' → ') || '空'}</p><p>建议顺序　{group.proposed_order?.join(' → ') ?? '等待规则发布'}</p></details>)}
    </section>}
  </section>;
}
