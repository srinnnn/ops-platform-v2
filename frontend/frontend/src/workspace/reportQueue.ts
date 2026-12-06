import {ApiError, type CoreEmployee} from '../api/core';
import {readDailyRuns} from '../api/dailyRuns';
import {bioreBrand} from '../api/p4';
import {allowedActions, readBrandAccess} from './brandAccess';
import {brandName,type Brand,type Application} from './catalog';

function dailyReportPath(brand: string, app: Application) {
  return brand === bioreBrand && app.module_id === 'P1' && app.application_id === 'p1-biore-daily-report'
    ? `/p1/${encodeURIComponent(brand)}/${encodeURIComponent(app.application_id)}/` : null;
}
import {isDailyReport,isReportBrand,readResult} from './StoreDailyReport';

type State='SCHEDULED'|'RUNNING'|'AWAITING_APPROVAL'|'FAILED'|'SUCCEEDED'|'UNKNOWN'|'CANCELLED';
export interface ReportRow {
  id:string; brandId:string; brandName:string; title:string; state:State; label:string;
  href:string; external:boolean; attention:boolean;
}
const states:Record<string,[State,string]>={
  awaiting_inputs:['AWAITING_APPROVAL','等待补传'],awaiting_dictionary:['AWAITING_APPROVAL','等待字段字典'],
  awaiting_resume:['AWAITING_APPROVAL','等待继续'],queued:['SCHEDULED','排队中'],pending:['SCHEDULED','等待处理'],
  running:['RUNNING','制作中'],validating:['RUNNING','校验中'],completed:['SUCCEEDED','已完成'],
  succeeded:['SUCCEEDED','已完成'],failed:['FAILED','失败'],cancelled:['CANCELLED','已取消'],partial:['UNKNOWN','部分完成'],
};
type Result={items:ReportRow[];errors:string[];supported:boolean};
export async function readReportQueue(brands:Brand[],user:CoreEmployee,signal:AbortSignal):Promise<Result>{
  const groups=await Promise.all(brands.filter(b=>b.status==='ACTIVE' && (b.brand_id===bioreBrand || isReportBrand(b.brand_id))).map(async brand=>{
    const id=brand.brand_id,name=brandName(brand);
    const result:Result={items:[],errors:[],supported:false};
    function row(task:string,date:string,raw:string,href:string,external:boolean):ReportRow{
      const code=raw.toLowerCase();
      const [state,label]=Object.hasOwn(states,code)?states[code]:['UNKNOWN' as const,'结果待核实'];
      return {id:task,brandId:id,brandName:name,title:date+' 日报',state,label,href,external,
        attention:['FAILED','UNKNOWN','AWAITING_APPROVAL'].includes(state)};
    }
    try{
      const access=await readBrandAccess(user.employee_id,id,user.is_superadmin,signal);
      if(!access.membershipEffective)return result;
      const app=access.apps.find(a=>a.active && allowedActions(a,access.permission).includes('view') &&
        (dailyReportPath(id,a) || isDailyReport(id,a)));
      if(!app)return result;
      result.supported=true;
      const path=dailyReportPath(id,app);
      if(path){
        const runs=await readDailyRuns(path,signal);
        result.items=runs.map(run=>row(run.job_id,run.report_date,run.state,path+'#run-'+run.job_id,true));
      }else{
        const response=await fetch('/p1/'+id+'/'+app.application_id+'/api/daily-reports',{signal,credentials:'same-origin',cache:'no-store',redirect:'error'});
        if(response.status===401 && !signal.aborted)window.dispatchEvent(new Event('portal-auth-expired'));
        if(!response.ok)throw new ApiError(response.status,'REPORT_READ_FAILED');
        const data=await response.json();
        if(!Array.isArray(data.items))throw Error('报数记录无效');
        result.items=data.items.map((value:Parameters<typeof readResult>[0])=>{
          const run=readResult(value,id);
          return row(run.task_id,run.report_date,run.state,'/workspace/p1?brand_id='+id+'#report-'+run.task_id,false);
        });
      }
    }catch(error){
      signal.throwIfAborted();
      if(error instanceof ApiError && error.status===403)result.supported=false;
      else result.errors.push(name+'日报读取失败。');
    }
    return result;
  }));
  signal.throwIfAborted();
  return {items:groups.flatMap(g=>g.items),errors:groups.flatMap(g=>g.errors),supported:groups.some(g=>g.supported)};
}
