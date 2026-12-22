import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {chromeDevices,couponBrowserScope,onlineReviewComputers,type ReviewComputer} from '../api/anfReviewStart';
import {isBrowserCoupon} from '../api/couponReviewStart';
import {registeredReviewTool} from './reviewEnrollment';
import type {ReviewScope} from './reviewTaskSubmission';

export type ComputerIntent={computer:ReviewComputer;operation:string;stillSelected:()=>boolean;key?:string;taskId?:string;executionId?:string;registered?:boolean};

export function usesComputer(scope:ReviewScope,operation:string){
  switch(registeredReviewTool(scope.brand_id,scope.application_id)){
    case 'bape':return operation==='price_review';
    case 'rapido':return ['price','listing_before','listing_after','coupon'].includes(operation);
    case 'columbia':return operation==='web'||operation==='coupon';
    default:return false;
  }
}

// A selection belongs to this form only. History and restored journals cannot authorize a computer.
export function useReviewComputer(scope:ReviewScope,operation:string,enabled:boolean,due?:string|null,busy=false){
  const employee=scope.employee_id;
  const bape=registeredReviewTool(scope.brand_id,scope.application_id)==='bape';
  const coupon=!due&&isBrowserCoupon(scope,operation);
  const [refresh,reload]=useState(0);
  const key=JSON.stringify([employee,scope.brand_id,scope.application_id,scope.shop_id,operation,due,refresh]);
  const active=enabled&&usesComputer(scope,operation);
  const [loaded,setLoaded]=useState<{key:string;items:ReviewComputer[];error?:boolean;legacy?:boolean;selected:string;browserError?:boolean}>();
  const confirmed=useRef<ComputerIntent|undefined>(undefined);
  useEffect(()=>{
    setLoaded(undefined);
    if(!active)return;
    const request=new AbortController();
    const signal=bape||coupon?AbortSignal.any([request.signal,AbortSignal.timeout(10000)]):request.signal;
    Promise.all([onlineReviewComputers(employee,signal).catch(()=>null),
      coupon?chromeDevices(employee,signal,couponBrowserScope).catch(()=>null):[]]).then(([rows,browsers])=>{
      if(request.signal.aborted)return;
      const items=(rows??[]).filter(item=>(bape?item.bape_ready===true:item.pilot_auto===true)&&Date.parse(item.expires_at)>(due?Date.parse(due):Date.now()));
      items.push(...(browsers??[]));
      if(new Set(items.map(item=>item.binding_id)).size!==items.length)throw Error();
      setLoaded({key,items,error:!rows,browserError:!browsers,legacy:!bape&&rows?.some(item=>item.pilot_auto!==true),
        selected:!bape&&items.length===1&&!coupon?items[0].binding_id:''});
    }).catch(()=>{if(!request.signal.aborted)setLoaded({key,items:[],selected:'',error:true});});
    return ()=>request.abort();
  },[active,key,employee,due,bape,coupon]);
  const current=active&&loaded?.key===key?loaded:undefined;
  const computer=current?.items.find(item=>item.binding_id===current.selected);
  const blocked=active&&(!current||Boolean(!bape&&current.items.length&&!computer));
  const live=useRef<ReviewComputer|undefined>(undefined);
  useLayoutEffect(()=>{
    live.current=computer;
    return ()=>{live.current=undefined;};
  },[computer]);
  function select(){
    if(blocked||computer&&Date.parse(computer.expires_at)<=Date.now())throw Error('请刷新执行电脑列表并核对本次执行电脑。');
    if(!active||!computer)return undefined;
    return {computer,operation,stillSelected:()=>live.current?.binding_id===computer.binding_id&&
      live.current.resource_id===computer.resource_id&&live.current.resource_generation===computer.resource_generation};
  }
  const field=active&&<fieldset disabled={busy} className="dw-task-scope"><legend>执行电脑</legend>
    {!current?<p role="status">正在核对本人已绑定的电脑…</p>:<>
      {current.legacy&&<p>旧版员工机不支持本次自动执行，请升级客户端并刷新电脑列表。</p>}
      {coupon&&current.browserError&&<p>暂时无法核实浏览器插件连接，请检查登记后刷新电脑列表。</p>}
      {current.items.length>(bape||coupon?0:1)&&<label>{bape?'执行方式':'选择执行电脑'}<select required={!bape} value={current.selected}
        onChange={event=>setLoaded({...current,selected:event.target.value})}>
        <option value="">{bape?'创建后手动打开员工机':'请选择本次执行电脑'}</option>
        {current.items.map(item=><option key={item.binding_id} value={item.binding_id}>{coupon?(item.client==='chrome'?'Chrome 插件 · ':'员工机 · '):''}{item.device_name}（{item.binding_id.slice(-6)}）</option>)}
      </select></label>}
      {!bape&&!coupon&&current.items.length===1&&<strong>{current.items[0].device_name}</strong>}
      {coupon&&!current.browserError&&!current.items.some(item=>item.client==='chrome')&&<p>如需使用 Chrome，请在员工数字工作站插件中登记本机并授权 RAPIDO 网站，再刷新电脑列表。</p>}
      {computer?.client==='chrome'?<p>确认创建后，所选浏览器将立即读取本单优惠券。请保持中台和商家后台已登录，采集后逐张人工核对。</p>:
        (bape||coupon?computer:current.items.length>0)&&<p>确认创建后，仅本次任务将在指定电脑{due?'到点':'立即'}自动执行。请保持员工机打开并连接，无需再点执行。</p>}
      {!current.items.length&&<p>{current.error?'暂时无法核对执行电脑。':bape?'暂无已配置 BAPE 且授权时间足够的在线电脑。':'暂无可在执行时使用的在线电脑。'}请打开本人员工机并确认已连接后刷新。直接创建需手动打开员工机。</p>}
      <button type="button" className="dw-button" onClick={()=>reload(v=>v+1)}>刷新电脑列表</button>
    </>}
  </fieldset>;
  return {field,blocked,select,confirmed};
}
