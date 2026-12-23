import {useEffect,useState} from 'react';
import {useAuth} from '../auth/AuthProvider.jsx';
import {ApiError} from '../api/core';
import {isDispatchModule,type DispatchRow} from '../api/platformTasks';
import type {Application,Brand} from './catalog';
import {allowedActions,readBrandAccess,ScopeMismatch} from './brandAccess';

export function useTaskAccess({row,brands,apps}:{row:DispatchRow;brands:Brand[];apps:Application[]}) {
  const {user}=useAuth(),actor=user?.employee_id??'';
  const brand=brands.find(item=>item.brand_id===row.brand_id);
  // “全部品牌”未加载单个品牌的应用目录，按任务所属品牌核对当前授权。
  const admin=user?.is_superadmin;
  const lookup=actor && typeof admin==='boolean' && !apps.length && brand?.status==='ACTIVE'
    ?JSON.stringify([actor,user?.revision,admin,row.brand_id,row.application_id,row.task_id,row.execution_id,brand.access_epoch,brand.revision]):undefined;
  const [access,setAccess]=useState<{lookup:string;brand:Brand;app?:Application;failed?:boolean}>();
  const checked=lookup && access?.lookup===lookup && access.brand===brand?access:undefined;
  useEffect(()=>{
    if(!lookup||!brand||typeof admin!=='boolean'){setAccess(undefined);return;}
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
    readBrandAccess(actor,brand.brand_id,admin,signal).then(grants=>{
      signal.throwIfAborted();
      const item=grants.membershipEffective && grants.apps.find(value=>value.application_id===row.application_id && isDispatchModule(value.module_id) && value.active===true);
      setAccess({lookup,brand,app:item?{...item,actions:allowedActions(item,grants.permission)}:undefined});
    }).catch(error=>{
      if(controller.signal.aborted)return;
      const denied=error instanceof ScopeMismatch || (error instanceof ApiError && [401,403,404].includes(error.status));
      setAccess({lookup,brand,failed:!denied});
    });
    return ()=>controller.abort();
  },[lookup,brand,actor,admin,row.application_id]);
  const app=!actor || brand?.status!=='ACTIVE' ? undefined : lookup ? checked?.app :
    apps.find(item=>item.application_id===row.application_id && isDispatchModule(item.module_id) && item.active===true);
  return {actor,user,brand,app,lookup,checking:!!lookup&&!checked,failed:checked?.failed};
}
