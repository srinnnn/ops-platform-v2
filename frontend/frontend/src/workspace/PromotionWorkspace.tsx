import React, {useId, useLayoutEffect, useRef, useState} from 'react';
import {csrfValue, isMaintenanceResponse} from '../api/http.js';
import {PromotionTask, hasCouponReader, PromotionError, canConfirm, creatingAttributes, historyItems, phases,
  type Batch, type HistoryItem} from './bapeCouponTask';
import './promotion-workspace.css';

const kinds = {COUPON:'普通券', LADDER:'阶梯券', SALE:'折扣专区'} as const;
type Kind = keyof typeof kinds;
type Scope = {
  brand:'AAPE'|'BAPE'; accessScope:string; brandId:string; applicationId:string; suspended:boolean;
  onDenied:(message:string)=>void;
};
type Operation = 'template'|'preview'|'export'|'confirm'|'history'|'verify';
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
  policy?:{audience:string;stores:string;payment:string;stacking:boolean;cap:number|null};
};
type Preview = {
  brand:string; shop:string; brand_id:string; application_id:string; writes_performed:number;
  name:string; observed_at:string; checked_at?:string; preview_sha256:string; source:string; status:'NEEDS_INPUT'|'PREVIEW_READY';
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
  PRODUCT_MISSING:'商城中未找到此商品，请核对商品编码。',
  PRODUCT_AMBIGUOUS:'商城中匹配到多条商品记录，请核对商品编码。',
  PRODUCT_NOT_FOUND:'找不到原商品，请补全原资料。',
  PRODUCT_STATUS_UNKNOWN:'请补全原商品状态。',
  PRODUCT_IN_WAREHOUSE:'商品在仓库中，请核对参活范围。',
  ORIGINAL_BANNERS_UNKNOWN:'原标签不明确，请核对并补全。',
  INVALID_CURRENT_PRICE:'请核对原售价。',
  INVALID_TARGET_PRICE:'请填写明确的目标售价。',
  DUPLICATE_PRODUCT:'商品编码重复，请核对参活商品。',
  SALE_GROUP_MISSING:'未匹配到小类，请核对分区、性别和分类。',
};

const text = (value:unknown):value is string => typeof value==='string' && value.trim().length>0;
const texts = (value:unknown) => Array.isArray(value) && value.every(text);
const validMenu = (menu:Menu|null) => menu===null || (text(menu?.title) && text(menu.image_ref) &&
  typeof menu.visible==='boolean' && (menu.link===null || text(menu.link)));
const price = (value:unknown) => text(value) && /^\d+(\.\d{1,2})?$/.test(value);
const date = (value:unknown) => text(value) && Number.isFinite(Date.parse(value));

function validPreview(p:Preview, source:string) {
  const ready = p.status === 'PREVIEW_READY';
  if (!text(p.name) || !date(p.observed_at) || p.source!==source ||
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
  const policy=rules?.policy;
  return (!policy || (policy.audience==='ALL' && policy.stores==='ALL' && policy.payment==='ALL' &&
    policy.stacking===false && policy.cap===null)) && rules?.distribution==='PRIVATE_QR' && rules.scope==='ALL_SKUS' &&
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
      delta.removed.every(code=>Number.isSafeInteger(p.removed_source_rows?.[code]) ||
        (source==='BROWSER_REPORT' && p.removed_source_rows===undefined))) &&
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

function Details({result:p,confirmed}:{result:Preview; confirmed:boolean}) {
  if (p.kind==='SALE') {
    const before=confirmed?'调整前':'当前';
    const after=confirmed?'确认值':'拟调整为';
    const changed = p.rows.filter(row=>row.state==='CHANGED');
    const prices = changed.filter(row=>row.current_price!==row.target_price).length;
    const tags = changed.filter(row=>JSON.stringify(row.before_banners)!==JSON.stringify(row.after_banners)).length;
    const navigation = p.navigation.filter(row=>row.state==='CHANGED').length;
    return <>
      <p>{confirmed?'已确认范围 · 售价':'拟调整售价'} {prices} 款 · 标签 {tags} 款 · 导航 {navigation} 项</p>
      <div className="promo-table promo-comparison"><table><caption>商品标签和售价（元）</caption>
        <thead><tr><th>原行 / 商品编码</th><th>{before}</th><th>{after}</th></tr></thead>
        <tbody>{p.rows.map(row=><tr key={row.source_row}>
          <th>{row.source_row} / {row.plu}<br/>{row.zone} · {row.subcategory || '待分组'}<br/>{states[row.state]}</th>
          <td data-label={before}>{row.current_price ?? '原价待核对'}<br/>{row.before_banners?.join('、') ?? '原标签待核对'}{row.before_banners?.length===0 && '无标签'}</td>
          <td data-label={after}>{row.target_price ?? '目标价待核对'}<br/>{row.after_banners?.join('、') || '待核对'}</td>
        </tr>)}</tbody>
      </table></div>
      {p.navigation.length>0 && <div className="promo-table promo-comparison"><table><caption>分区和小类导航</caption>
        <thead><tr><th>分区 / 标签</th><th>{before}</th><th>{after}</th></tr></thead>
        <tbody>{p.navigation.map((row,index)=><tr key={index}>
          <th>{row.zone} / {row.banner}<br/>{states[row.state]}</th>
          <td data-label={before}><MenuDetails menu={row.before}/></td><td data-label={after}><MenuDetails menu={row.after}/></td>
        </tr>)}</tbody>
      </table></div>}
    </>;
  }
  const {rules,delta} = p;
  return <>
    <p>{rules.tiers.map(t=>'满 '+t.threshold+(rules.unit==='COUNT'?' 件':' 元')+
      (rules.benefit==='REDUCTION'?' 减 '+t.value+' 元':' 打 '+t.value+' 折')).join('，')}</p>
    <p>领券　{period(rules.claim)}<br/>使用　{period(rules.use)}</p>
    <p>非公开太阳码领取{rules.channel && (rules.channel==='MINI_PROGRAM'?' · 小程序使用':' · 线下使用')} · 共 {rules.quantity} 张 · 每人限领 {rules.per_person} 张</p>
    {rules.policy && <p>全部人群 · 全部门店 · 支付方式不限 · 不可叠加 · 优惠无上限</p>}
    {rules.replace_activity && <p>替换活动　{rules.replace_activity} · 原版本 {p.previous_version || '待补全'}</p>}
    {delta && <p>新增 {delta.added.length} 款 · 移除 {delta.removed.length} 款 · 不变 {delta.unchanged.length} 款</p>}
    <div className="promo-table"><table>
      <caption>整款商品 · 包含所有规格</caption>
      <thead><tr><th>原表行号</th><th>商品编码</th><th>变动</th></tr></thead>
      <tbody>
        {delta?.removed.map(code=><tr key={code}><td>{p.removed_source_rows?'原清单第 '+p.removed_source_rows[code]+' 行':'原活动清单'}</td><td>{code}</td><td>移除</td></tr>)}
        {p.rows.map(row=><tr key={row.plu}><td>{row.source_row}</td><td>{row.plu}</td><td>{states[row.state]}</td></tr>)}
      </tbody>
    </table></div>
  </>;
}

function PreviewDetails({result,creating,confirmed}:{result:Preview; creating:boolean; confirmed:boolean}) {
  return <section aria-label="活动预览" className="promo-preview">
    <h3>{confirmed && '已确认的配置 · '}{result.name} · 参活 {result.rows.length} 款</h3>
    <p className="promo-origin">{result.source==='BROWSER_REPORT'
      ? '商品信息来自插件回传'
      : '依据表内资料'} · {timestamp(result.source==='BROWSER_REPORT' ? result.checked_at! : result.observed_at)} · 时间均为北京时间</p>
    {!creating && result.issues.length>0 && <div role="alert">
      <strong>有 {result.issues.length} 处待处理，请修正后重新上传。</strong>
      <ul>{result.issues.map((issue,index)=><li key={index}>
        {[issue.source_row && '第 '+issue.source_row+' 行',issue.plu,issue.zone,issue.banner,
          Object.hasOwn(reasons,issue.reason) ? reasons[issue.reason] : '请核对原表内容。'].filter(Boolean).join(' · ')}
      </li>)}</ul>
    </div>}
    <Details result={result} confirmed={confirmed}/>
  </section>;
}

const pendingText = {
  template:'正在准备模板…', preview:'正在上传并核对原表…', export:'正在核对预览并生成文件…',
  confirm:'正在确认本次配置，请勿重复提交…', history:'正在读取任务记录…', verify:'正在核实原任务…',
};

function Progress({batch}:{batch:Batch<Preview>}) {
  const {phase,differences,message,environment}=batch;
  const warning=['uncertain','differences','blocked'].includes(phase);
  return <section className="promo-progress" aria-label="配置进度">
    <p role={warning?'alert':'status'}>
      <strong>{environment==='isolated' ? '隔离测试 · 实店未修改' : '商城只读'}</strong>
      {' · '}{message.includes(phases[phase]) ? message : phases[phase]+(message ? '。'+message : '')}
    </p>
    {creatingAttributes(batch) && <p>待创建标签　{batch.pending_attributes!.join('、')}。创建后重新读取标签编号，再核对导航和价格。</p>}
    {differences.length>0 && <ul className="promo-differences" aria-label="待核对差异">
      {differences.map((item,i)=><li key={i}>{item}</li>)}
    </ul>}
  </section>;
}

function Steps({batch}:{batch:Batch<Preview>}) {
  if (batch.environment!=='isolated' || !batch.steps.length) return null;
  const receipts=batch.steps.filter(step=>step.reference);
  return <div className="promo-steps">
    <ol aria-label="执行步骤">
      {batch.steps.map(({name,status},i)=><li key={i}>
        <span>{name}</span><strong>{status}</strong>
      </li>)}
    </ol>
    {receipts.length>0 && <details key={batch.task_id}>
      <summary>回执详情（{receipts.length}）</summary>
      <dl>{receipts.map(({name,reference},i)=><div key={i}><dt>{name}</dt><dd>{reference}</dd></div>)}</dl>
    </details>}
  </div>;
}

function Workbook({kind,brand,brandId,applicationId,accessScope,suspended,onDenied}:Scope & {kind:Kind}) {
  const [file,setFile] = useState<File>();
  const [preview,setPreview] = useState<{result:Preview; content:string}>();
  const [pending,setPending] = useState<Operation>();
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [progress,setProgress] = useState('');
  const [exportFeedback,setExportFeedback] = useState(false);
  const [batch,setBatch] = useState<Batch<Preview>>();
  const [history,setHistory] = useState<HistoryItem[]>();
  const active = useRef<AbortController|null>(null);
  const instructions = useId();
  const bape = brand==='BAPE' && applicationId==='p3-bape-promotion-config';
  const [task,setTask] = useState(()=>bape && hasCouponReader()
    ? new PromotionTask(accessScope,kind) : undefined);
  const restoring = useRef(!!task?.id);

  // Periodic authorization checks must never replay a confirmation.
  useLayoutEffect(()=>{
    if (!suspended && (pending || restoring.current)) {
      void run(!pending || pending==='confirm' || pending==='verify' ? 'preview' : pending,file);
    }
    return ()=>{
      active.current?.abort();
      active.current=null;
    };
  }, [suspended]);

  const needsCheck=!!task?.id && (!batch || ['uncertain','running','review'].includes(batch.phase));
  const canReplace=!needsCheck && (!pending || (task && pending==='preview' && (!batch || batch.phase==='collect')));

  async function run(operation:Operation, source?:File, replace=false, openId?:string) {
    if (suspended || (operation==='export' && preview?.result.status!=='PREVIEW_READY') ||
        (operation==='confirm' && (!task || !canConfirm(batch))) ||
        (operation==='verify' && !task?.id)) return;
    if ((replace && !openId && !canReplace) || (active.current && !(replace && canReplace))) return;
    if (replace) {
      active.current?.abort();
      if (bape) (task ?? new PromotionTask(accessScope,kind)).clear();
      if (openId) task?.open(openId);
      setBatch(undefined);
    }
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    setPending(operation);
    setExportFeedback(operation==='export');
    setError('');
    setNotice('');
    setProgress('');
    setHistory(undefined);
    if (operation==='preview') {
      setPreview(undefined);
      setFile(source);
    }
    if (operation==='confirm') setBatch(undefined);

    function denied(message:string):never {
      task?.clear();
      onDenied(message);
      throw new PromotionError(message);
    }

    async function request(body:Record<string,unknown>) {
      signal.throwIfAborted();
      const csrf = csrfValue();
      if (!csrf) return denied('登录状态已变化，请重新登录后核对权限。');
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brandId)+'/'+applicationId, {
        method:'POST', credentials:'same-origin', redirect:'error', cache:'no-store',
        headers:{'Content-Type':'application/json', 'X-CSRF-Token':csrf},
        signal:AbortSignal.any([signal,AbortSignal.timeout(60000)]),
        body:JSON.stringify({kind,...body}),
      });
      const data = await response.json().catch(()=>null);
      signal.throwIfAborted();
      if (response.status===401) {
        window.dispatchEvent(new CustomEvent('portal-auth-expired'));
        return denied('登录已失效，请重新登录。');
      }
      if (response.status===403 || response.status===404)
        return denied('当前无法使用此品牌的活动配置，请重新核对授权。');
      if (isMaintenanceResponse(response,data)) window.dispatchEvent(new CustomEvent('portal-maintenance'));
      if (response.status!==200) {
        if (response.status===409 || (operation==='export' && response.status===422)) {
          setPreview(undefined);
          setBatch(undefined);
          throw new PromotionError(task?.id ? '任务进度已变化，请重新核实原任务。'
            : '本次资料和预览已不一致，请重新预览后再下载。',response.status);
        }
        if (response.status===413) throw new PromotionError('原表过大，请核对文件大小和模板内容。');
        if (response.status===400 || response.status===422) throw new PromotionError(text(data?.error?.message)
          ? data.error.message : '请核对模板中的活动设置和商品资料，修正后重新上传。',response.status);
        if (task && response.status===503) {
          if (!task.id && data?.error?.code==='COLLECTION_NOT_CONNECTED') {
            setTask(undefined);
            throw new PromotionError('自动核对服务未接通，重新预览将仅核对表内资料。',503);
          }
          throw new PromotionError('BAPE 核对服务暂未接通，请稍后核对原任务。',503);
        }
        throw new PromotionError('活动配置服务暂不可用，请稍后重试。',response.status);
      }
      if (data?.brand_id!==brandId || data.application_id!==applicationId || data.writes_performed!==0 || data.kind!==kind)
        throw new PromotionError('返回的内容与当前品牌或活动类型不符，请重新核对。');
      return data;
    }

    function display(data:Preview,content:string) {
      if (data.brand!==brand || data.shop!==brandId || data.kind!==kind || data.writes_performed!==0 ||
          (task && (data.brand_id!==brandId || data.application_id!==applicationId || !date(data.checked_at))) ||
          !validPreview(data,task ? 'BROWSER_REPORT' : 'SUPPLIED_SNAPSHOT'))
        throw new PromotionError('无法核实预览结果，请重新预览。');
      setPreview({result:data,content});
    }

    try {
      if (operation==='history') {
        const data=await request({operation});
        signal.throwIfAborted();
        setHistory(historyItems(data.items,kind));
      } else if (operation==='preview' || operation==='confirm' || operation==='verify') {
        let content = '';
        if (!task?.id) {
          if (!source?.size || !/\.xlsx$/i.test(source.name) || source.size>1_500_000) {
            setFile(undefined);
            throw new PromotionError('请选择已填写的 .xlsx 模板，文件大小不超过 1.5 MB。');
          }
          content = await encodeFile(source);
        }
        signal.throwIfAborted();
        if (task) {
          await task.run<Preview>(request,content,signal,setProgress,next=>{
            if (next.preview) display(next.preview,'');
            else setPreview(undefined);
            setBatch(next);
          },operation==='confirm'?batch:undefined,operation==='verify');
        } else {
          const data=await request({operation,file_base64:content});
          signal.throwIfAborted();
          display(data,content);
        }
      } else {
        const data = await request(operation==='template' ? {operation} : {
          ...(task ? {operation:'task_export',task_id:task.id} : {operation,file_base64:preview!.content}),
          preview_sha256:preview!.result.preview_sha256,
        });
        signal.throwIfAborted();
        download(data);
        setNotice(operation==='template' ? '已发起模板下载，请填写后上传。' : '已发起待核对文件下载，请在浏览器下载列表中查看。店铺未修改。');
      }
    } catch (e) {
      if (!signal.aborted) {
        setError(e instanceof PromotionError ? e.message : task?.id ?
          '结果待确认，请检查连接后核实原任务，勿重复提交。' : '暂时无法读取结果，请检查连接后重试。');
      }
    } finally {
      if (!signal.aborted) {
        restoring.current=false;
        active.current = null;
        setPending(undefined);
      }
    }
  }

  const feedback = <>
    {error && <p role="alert">{task?.progress}{error} {!needsCheck && (file || task?.id) && !preview &&
      <button className="dw-button" type="button" onClick={()=>void run('preview',file)}>{task?.id ? '继续核对' : '重新预览'}</button>}</p>}
    {(pending || notice) && <p role="status">{pending ? progress || pendingText[pending] : notice}</p>}
  </>;
  const showFooter=canConfirm(batch) || (preview?.result.status==='PREVIEW_READY' && (!task || batch?.phase==='preview'));
  return <>
    <p id={instructions}>{needsCheck
      ? (pending ? '正在处理原任务，确认结果前不能重新上传。' : '请先核实原任务，确认结果前不能重新上传。')
      :
      <>下载 {brand} {kinds[kind]}模板，{bape
        ? task ? '上传后由插件自动读取商品，资料核对时间可留空。' : '未连接插件服务，上传后仅核对表内资料。'
        : '填好后上传即可预览。'}仅支持 .xlsx，最大 1.5 MB。</>}</p>
    <div className="promo-files">
      <button type="button" className="dw-button" disabled={!!pending} onClick={()=>void run('template')}>下载模板</button>
      <label className="dw-button promo-upload">
        {file || task?.id ? '重新上传原表' : '上传原表'}
        <input type="file" accept=".xlsx" disabled={!canReplace} aria-describedby={instructions}
          onChange={event=>{
            const next = event.target.files?.[0];
            event.target.value = '';
            if (next) void run('preview',next,true);
          }}/>
      </label>
      {task && <button type="button" className="dw-button" disabled={!!pending} aria-expanded={!!history}
        onClick={()=>history ? setHistory(undefined) : void run('history')}>{history?'收起记录':'查看任务记录'}</button>}
      {file && <span>{file.name}</span>}
    </div>
    {history && (history.length ? <ul className="promo-history" aria-label={kinds[kind]+'任务记录'}>
      {history.map(row=><li key={row.task_id}>
        <button type="button" onClick={()=>void run('preview',undefined,true,row.task_id)}>
          <span>{row.name} · {row.total} 款{row.updated_at && <small>{timestamp(row.updated_at)} 更新</small>}</span>
          <span>{phases[row.phase]} ›</span>
        </button>
      </li>)}
    </ul> : <p role="status">还没有{kinds[kind]}任务记录。</p>)}
    {(!exportFeedback || !showFooter) && feedback}
    {batch && <Progress batch={batch}/>}
    {needsCheck && !pending && <button className="dw-button promo-verify" type="button" onClick={()=>void run('verify')}>核实原任务</button>}
    {batch && batch.phase!=='preview' && <Steps batch={batch}/>}
    {preview && <PreviewDetails result={preview.result} creating={creatingAttributes(batch)}
      confirmed={!!batch && !['collect','preview','blocked'].includes(batch.phase) && !creatingAttributes(batch)}/>}
    {batch?.phase==='preview' && <Steps batch={batch}/>}
    {showFooter && <footer className={'promo-download'+(canConfirm(batch)?' promo-execute':'')}>
      {exportFeedback ? feedback : <span><strong>{brand} {kinds[kind]}</strong>　{canConfirm(batch)?'仅在隔离环境执行':'待核对 · 未提交店铺'}</span>}
      {preview?.result.status==='PREVIEW_READY' && <button type="button" className="dw-button" disabled={!!pending} onClick={()=>void run('export')}>下载待核对文件</button>}
      {canConfirm(batch) && <button type="button" className="dw-button" disabled={!!pending}
        onClick={()=>void run('confirm')}>{creatingAttributes(batch)?'确认创建标签':'确认执行'}</button>}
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
