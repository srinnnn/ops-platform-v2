import React, {useId, useLayoutEffect, useRef, useState} from 'react';
import {csrfValue, isMaintenanceResponse} from '../api/http.js';
import './promotion-workspace.css';

const kinds = {COUPON:'普通券', LADDER:'阶梯券', SALE:'折扣专区'} as const;
type Kind = keyof typeof kinds;
type Scope = {
  brand:'AAPE'|'BAPE'; brandId:string; applicationId:string; suspended:boolean;
  onDenied:(message:string)=>void;
};
type Operation = 'template'|'preview'|'export';
type Row = {source_row:number; plu:string};
type SaleRow = Row & {
  state:'CHANGED'|'UNCHANGED'|'BLOCKED'; zone:string; subcategory:string|null;
  before_banners:string[]|null; after_banners:string[]|null; current_price:string|null; target_price:string|null;
};
type Menu = {title:string; link:string|null; image_ref:string; visible:boolean};
type Navigation = {zone:string; banner:string; state:SaleRow['state']; before:Menu|null; after:Menu|null};
type Issue = {source_row?:number; plu?:string; zone?:string; banner?:string; reason:string};
type Window = {start:string; end:string};
type Rules = {
  unit:'AMOUNT'|'COUNT'; benefit:'DISCOUNT'|'REDUCTION'; tiers:{threshold:string|number;value:string}[];
  claim:Window; use:Window; quantity:number; per_person:number; channel?:'MINI_PROGRAM'|'OFFLINE';
  distribution:string; scope:string; replace_activity?:string;
};
type Preview = {
  name:string; observed_at:string; preview_sha256:string; source:string; status:'NEEDS_INPUT'|'PREVIEW_READY';
  summary:{input_rows:number; issues:number}; issues:Issue[];
} & (
  {kind:'SALE'; rows:SaleRow[]; navigation:Navigation[]} |
  {kind:'COUPON'|'LADDER'; rules:Rules; previous_version:string|null;
    delta:{added:string[]; removed:string[]; unchanged:string[]}|null; removed_source_rows?:Record<string,number>;
    rows:(Row & {state:'ADDED'|'UNCHANGED'|'UNKNOWN'})[]}
);

const states = {CHANGED:'变更', UNCHANGED:'不变', ADDED:'新增', BLOCKED:'待处理', UNKNOWN:'待核对'};
const reasons:Record<string,string> = {
  CLAIM_AFTER_EXPIRY:'领券结束晚于使用截止，请调整时段。',
  PREVIOUS_PRODUCTS_UNKNOWN:'请补全原活动的商品清单后再比较。',
  NAVIGATION_LINK_MISMATCH:'原导航指向了其他标签，请核对链接。',
  NAVIGATION_LINK_UNKNOWN:'无法识别原导航指向的标签，请核对链接和属性值。',
  UNRELATED_NAVIGATION:'此导航不属于参活分区或小类，请核对范围。',
  NAVIGATION_MISSING:'请补全分区和小类的导航内容。',
  BANNER_ATTRIBUTE_ID_MISSING:'请补全本店标签属性编号。',
  BANNER_VALUE_ID_MISSING:'请补全标签对应的属性值编号。',
  BANNER_VALUE_MISSING:'未找到对应标签，请补全本店属性值。',
  AMBIGUOUS_BANNER_VALUE:'标签名称或编号重复，请核对属性值。',
  NAVIGATION_GROUP_CONFLICT:'标签与其他分区的导航冲突，请核对原导航。',
  BANNER_GROUP_CONFLICT:'商品标签指向了其他分区或小类，请核对归属。',
  AMBIGUOUS_PRODUCT:'原资料中此商品出现多次，请核对商品编码。',
  PRODUCT_NOT_FOUND:'找不到原商品，请补全原资料。',
  PRODUCT_STATUS_UNKNOWN:'请补全原商品状态。',
  PRODUCT_IN_WAREHOUSE:'商品在仓库中，请核对参活范围。',
  ORIGINAL_BANNERS_UNKNOWN:'原标签不明确，请核对并补全。',
  INVALID_CURRENT_PRICE:'请核对原售价。',
  INVALID_TARGET_PRICE:'请填写明确的目标售价。',
  DUPLICATE_PRODUCT:'商品编码重复，请核对参活商品。',
  SALE_GROUP_MISSING:'未匹配到小类，请核对分区、性别和分类。',
};

class PromotionError extends Error {}
const text = (value:unknown):value is string => typeof value==='string' && value.trim().length>0;
const texts = (value:unknown) => Array.isArray(value) && value.every(text);
const validMenu = (menu:Menu|null) => menu===null || (text(menu?.title) && text(menu.image_ref) &&
  typeof menu.visible==='boolean' && (menu.link===null || text(menu.link)));
const price = (value:unknown) => text(value) && /^\d+(\.\d{1,2})?$/.test(value);
const date = (value:unknown) => text(value) && Number.isFinite(Date.parse(value));

function validPreview(p:Preview) {
  const ready = p.status === 'PREVIEW_READY';
  if (!text(p.name) || !date(p.observed_at) || p.source!=='SUPPLIED_SNAPSHOT' ||
    !text(p.preview_sha256) || !/^[a-f0-9]{64}$/.test(p.preview_sha256) ||
    !Array.isArray(p.issues) || p.issues.length!==p.summary?.issues ||
    !p.issues.every(i=>text(i?.reason) && [i.plu,i.zone,i.banner].every(v=>v===undefined || text(v)) &&
      (i.source_row===undefined || Number.isSafeInteger(i.source_row))) ||
    p.status!==(p.issues.length ? 'NEEDS_INPUT' : 'PREVIEW_READY') ||
    !Array.isArray(p.rows) || !p.rows.length || p.rows.length!==p.summary.input_rows ||
    !p.rows.every(r=>Number.isSafeInteger(r?.source_row) && text(r.plu))) return false;
  if (p.kind==='SALE') {
    const validState = (state:string) => state==='UNCHANGED' || state==='CHANGED' || (!ready && state==='BLOCKED');
    return p.rows.every(r=>validState(r.state) && text(r.zone) && (text(r.subcategory) || (!ready && r.subcategory===null)) &&
      [r.current_price,r.target_price].every(v=>price(v) || (!ready && v===null)) &&
      [r.before_banners,r.after_banners].every(v=>texts(v) || (!ready && v===null))) &&
      Array.isArray(p.navigation) && (!ready || p.navigation.length>0) &&
      p.navigation.every(n=>text(n?.banner) && text(n.zone) && validState(n.state) &&
        validMenu(n.before) && validMenu(n.after) && (!ready || text(n.after?.link)));
  }
  const {rules,delta} = p;
  return rules?.distribution==='PRIVATE_QR' && rules.scope==='ALL_SKUS' &&
    (p.kind==='LADDER' || rules.channel==='MINI_PROGRAM' || rules.channel==='OFFLINE') &&
    (rules.unit==='AMOUNT' || (p.kind==='LADDER' && rules.unit==='COUNT')) &&
    (rules.benefit==='DISCOUNT' || rules.benefit==='REDUCTION') &&
    Number.isSafeInteger(rules.quantity) && Number.isSafeInteger(rules.per_person) &&
    [rules.claim,rules.use].every(w=>date(w?.start) && date(w.end)) &&
    Array.isArray(rules.tiers) && rules.tiers.length>0 && rules.tiers.every(t=>price(t?.value) &&
      (rules.unit==='COUNT' ? Number.isSafeInteger(t.threshold) : price(t.threshold))) &&
    (rules.replace_activity===undefined || text(rules.replace_activity)) &&
    (p.previous_version===null || text(p.previous_version)) &&
    (delta===null ? !ready : [delta.added,delta.removed,delta.unchanged].every(texts) &&
      delta.removed.every(code=>Number.isSafeInteger(p.removed_source_rows?.[code]))) &&
    p.rows.every(r=>r.state==='ADDED' || r.state==='UNCHANGED' || (!ready && r.state==='UNKNOWN'));
}

function encodeFile(file:File) {
  return new Promise<string>((resolve,reject)=>{
    const reader = new FileReader();
    reader.onload = ()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror = ()=>reject(new PromotionError('无法读取文件，请关闭占用文件的程序后重新选择。'));
    reader.readAsDataURL(file);
  });
}

function download({filename,file_base64}:{filename:string; file_base64:string}) {
  if (!text(filename) || /[\\\/\u0000-\u001f<>:"|?*\u202a-\u202e]/.test(filename) || !filename.endsWith('.xlsx') ||
      !text(file_base64) || !file_base64.startsWith('UEsDB')) throw new PromotionError('文件内容异常，请重新下载。');
  const bytes = Uint8Array.from(atob(file_base64), c=>c.charCodeAt(0));
  const blob = new Blob([bytes], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href), 1000);
}

const time = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const timestamp = (value:string) => time.format(new Date(value));
const period = (w:Window) => timestamp(w.start)+' 至 '+timestamp(w.end);

function MenuDetails({menu}:{menu:Menu|null}) {
  return menu ? <>{menu.title} · {menu.visible?'显示':'隐藏'}<br/>图片　{menu.image_ref}<br/>{menu.link || '链接待核对'}</> : <>无</>;
}

function Details({result:p}:{result:Preview}) {
  if (p.kind==='SALE') {
    const changed = p.rows.filter(row=>row.state==='CHANGED');
    const prices = changed.filter(row=>row.current_price!==row.target_price).length;
    const tags = changed.filter(row=>JSON.stringify(row.before_banners)!==JSON.stringify(row.after_banners)).length;
    const navigation = p.navigation.filter(row=>row.state==='CHANGED').length;
    return <>
      <p>拟调整售价 {prices} 款 · 更新标签 {tags} 款 · 变更导航 {navigation} 项</p>
      <div className="promo-table promo-comparison"><table><caption>商品标签和售价（元）</caption>
        <thead><tr><th>原行 / 商品编码</th><th>当前</th><th>拟调整为</th></tr></thead>
        <tbody>{p.rows.map(row=><tr key={row.source_row}>
          <th>{row.source_row} / {row.plu}<br/>{row.zone} · {row.subcategory || '待分组'}<br/>{states[row.state]}</th>
          <td>{row.current_price ?? '原价待核对'}<br/>{row.before_banners?.join('、') ?? '原标签待核对'}{row.before_banners?.length===0 && '无标签'}</td>
          <td>{row.target_price ?? '目标价待核对'}<br/>{row.after_banners?.join('、') || '待核对'}</td>
        </tr>)}</tbody>
      </table></div>
      {p.navigation.length>0 && <div className="promo-table promo-comparison"><table><caption>分区和小类导航</caption>
        <thead><tr><th>分区 / 标签</th><th>当前</th><th>拟调整为</th></tr></thead>
        <tbody>{p.navigation.map((row,index)=><tr key={index}>
          <th>{row.zone} / {row.banner}<br/>{states[row.state]}</th>
          <td><MenuDetails menu={row.before}/></td><td><MenuDetails menu={row.after}/></td>
        </tr>)}</tbody>
      </table></div>}
    </>;
  }
  const {rules,delta} = p;
  return <>
    <p>非公开太阳码领取{rules.channel && (rules.channel==='MINI_PROGRAM'?' · 小程序使用':' · 线下使用')} · 共 {rules.quantity} 张 · 每人限领 {rules.per_person} 张</p>
    <p>{rules.tiers.map(t=>'满 '+t.threshold+(rules.unit==='COUNT'?' 件':' 元')+
      (rules.benefit==='REDUCTION'?' 减 '+t.value+' 元':' 打 '+t.value+' 折')).join('，')}</p>
    <p>领券　{period(rules.claim)}<br/>使用　{period(rules.use)}</p>
    {rules.replace_activity && <p>替换活动　{rules.replace_activity} · 原版本 {p.previous_version || '待补全'}</p>}
    {delta && <p>新增 {delta.added.length} 款 · 移除 {delta.removed.length} 款 · 不变 {delta.unchanged.length} 款</p>}
    <div className="promo-table"><table>
      <caption>整款商品 · 包含所有规格</caption>
      <thead><tr><th>原表行号</th><th>商品编码</th><th>变动</th></tr></thead>
      <tbody>
        {delta?.removed.map(code=><tr key={code}><td>原清单第 {p.removed_source_rows?.[code]} 行</td><td>{code}</td><td>移除</td></tr>)}
        {p.rows.map(row=><tr key={row.plu}><td>{row.source_row}</td><td>{row.plu}</td><td>{states[row.state]}</td></tr>)}
      </tbody>
    </table></div>
  </>;
}

function PreviewDetails({result}:{result:Preview}) {
  return <section aria-label="活动预览" className="promo-preview">
    <h3>{result.name} · 参活 {result.rows.length} 款</h3>
    <p className="promo-origin">依据表内资料 · {timestamp(result.observed_at)} · 时间均为北京时间</p>
    {result.issues.length>0 && <div role="alert">
      <strong>有 {result.issues.length} 处待处理，请修正后重新上传。</strong>
      <ul>{result.issues.map((issue,index)=><li key={index}>
        {[issue.source_row && '第 '+issue.source_row+' 行',issue.plu,issue.zone,issue.banner,
          Object.hasOwn(reasons,issue.reason) ? reasons[issue.reason] : '请核对原表内容。'].filter(Boolean).join(' · ')}
      </li>)}</ul>
    </div>}
    <Details result={result}/>
  </section>;
}

const pendingText = {template:'正在准备模板…', preview:'正在上传并核对原表…', export:'正在核对预览并生成文件…'};

function Workbook({kind,brand,brandId,applicationId,suspended,onDenied}:Scope & {kind:Kind}) {
  const [file,setFile] = useState<File>();
  const [preview,setPreview] = useState<{result:Preview; content:string}>();
  const [pending,setPending] = useState<Operation>();
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [exportFeedback,setExportFeedback] = useState(false);
  const active = useRef<AbortController|null>(null);
  const instructions = useId();

  // Periodic scope checks temporarily hide the form. Only restart the same read once access is reconfirmed.
  useLayoutEffect(()=>{
    if (!suspended && pending) void run(pending,file);
    return ()=>{
      active.current?.abort();
      active.current = null;
    };
  }, [suspended]);

  async function run(operation:Operation, source?:File) {
    if (suspended || active.current || (operation==='export' && preview?.result.status!=='PREVIEW_READY')) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(operation);
    setExportFeedback(operation==='export');
    setError('');
    setNotice('');
    if (operation==='preview') {
      setPreview(undefined);
      setFile(source);
    }
    try {
      let content = '';
      if (operation==='preview') {
        if (!source?.size || !/\.xlsx$/i.test(source.name) || source.size>1_500_000) {
          setFile(undefined);
          throw new PromotionError('请选择已填写的 .xlsx 模板，文件大小不超过 1.5 MB。');
        }
        content = await encodeFile(source);
      } else if (operation==='export') content = preview!.content;
      if (controller.signal.aborted) return;
      const csrf = csrfValue();
      if (!csrf) return onDenied('登录状态已变化，请重新登录后核对权限。');
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brandId)+'/'+applicationId, {
        method:'POST', credentials:'same-origin', redirect:'error', cache:'no-store',
        headers:{'Content-Type':'application/json', 'X-CSRF-Token':csrf},
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(60000)]),
        body:JSON.stringify({kind,operation,...(content ? {file_base64:content} : {}),
          ...(operation==='export' ? {preview_sha256:preview!.result.preview_sha256} : {})}),
      });
      const data = await response.json().catch(()=>null);
      if (controller.signal.aborted) return;
      if (response.status===401) {
        window.dispatchEvent(new CustomEvent('portal-auth-expired'));
        return onDenied('登录已失效，请重新登录。');
      }
      if (response.status===403 || response.status===404) return onDenied('当前无法使用此品牌的活动配置，请重新核对授权。');
      if (isMaintenanceResponse(response,data)) window.dispatchEvent(new CustomEvent('portal-maintenance'));
      if (response.status!==200) {
        if (response.status===409 || (operation==='export' && response.status===422)) {
          setPreview(undefined);
          throw new PromotionError('本次资料和预览已不一致，请重新预览后再下载。');
        }
        if (response.status===413) throw new PromotionError('原表过大，请核对文件大小和模板内容。');
        if (response.status===400 || response.status===422) throw new PromotionError(text(data?.error?.message)
          ? data.error.message : '请核对模板中的活动设置和商品资料，修正后重新上传。');
        throw new PromotionError('活动配置服务暂不可用，请稍后重试。');
      }
      if (data?.brand_id!==brandId || data.application_id!==applicationId || data.writes_performed!==0 || data.kind!==kind) {
        throw new PromotionError('返回的内容与当前品牌或活动类型不符，请重新核对。');
      }
      if (operation==='preview') {
        if (data.brand!==brand || data.shop!==brandId || !validPreview(data)) throw new PromotionError('无法核实预览结果，请重新预览。');
        setPreview({result:data,content});
      } else {
        download(data);
        setNotice(operation==='template' ? '已发起模板下载，请填写后上传。' : '已发起待核对文件下载，请在浏览器下载列表中查看。店铺未修改。');
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof PromotionError ? e.message : '暂时无法读取结果，请检查连接后重试。');
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setPending(undefined);
      }
    }
  }

  const feedback = <>
    {error && <p role="alert">{error} {file && !preview && <button className="dw-button" type="button" onClick={()=>void run('preview',file)}>重新预览</button>}</p>}
    {(pending || notice) && <p role="status">{pending ? pendingText[pending] : notice}</p>}
  </>;
  return <>
    <p id={instructions}>下载 {brand} {kinds[kind]}模板，填好后上传即可预览。仅支持 .xlsx，最大 1.5 MB。</p>
    <div className="promo-files">
      <button type="button" className="dw-button" disabled={!!pending} onClick={()=>void run('template')}>下载模板</button>
      <label className="dw-button promo-upload">
        {file ? '重新上传原表' : '上传原表'}
        <input type="file" accept=".xlsx" disabled={!!pending} aria-describedby={instructions}
          onChange={event=>{
            const next = event.target.files?.[0];
            event.target.value = '';
            if (next) void run('preview',next);
          }}/>
      </label>
      {file && <span>{file.name}</span>}
    </div>
    {(!exportFeedback || !preview) && feedback}
    {preview && <PreviewDetails result={preview.result}/>}
    {preview?.result.status==='PREVIEW_READY' && <footer className="promo-download">
      {exportFeedback ? feedback : <span><strong>{brand} {kinds[kind]}</strong>　待核对 · 未提交店铺</span>}
      <button type="button" className="dw-button" disabled={!!pending} onClick={()=>void run('export')}>下载待核对文件</button>
    </footer>}
  </>;
}

export default function PromotionWorkspace(scope:Scope) {
  const [kind,setKind] = useState<Kind>('COUPON');
  const group = useId();
  return <section className="promo-workspace" aria-label="优惠活动配置">
    <fieldset className="task-create-modes"><legend>活动类型</legend>
      {(Object.keys(kinds) as Kind[]).map(key=><label key={key}>
        <input type="radio" name={group} checked={kind===key} onChange={()=>setKind(key)}/>{kinds[key]}
      </label>)}
    </fieldset>
    <Workbook {...scope} key={kind} kind={kind}/>
  </section>;
}
