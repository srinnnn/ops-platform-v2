import type {DispatchPage} from '../api/platformTasks';
import type {Application,Brand} from './catalog';

export function scopedTasks(page:DispatchPage, brand:string, brands:Brand[], apps:Application[]) {
  const visible=new Set(brands.filter(item=>item.status==='ACTIVE').map(item=>item.brand_id));
  const allowed=new Set(apps.filter(app=>app.active && app.actions.includes('view')).map(app=>app.application_id));
  // A single-brand directory can only authorize its own applications.
  if(page?.source!=='core_executions' || !Array.isArray(page.items) || page.items.some(row=>
    !row || !visible.has(row.brand_id) || (brand && (row.brand_id!==brand || !allowed.has(row.application_id))))) {
    throw Error('任务与当前可查看的范围不一致。');
  }
  return page.items;
}
