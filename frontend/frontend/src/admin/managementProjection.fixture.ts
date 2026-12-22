export const sourceFields=(basis='task_created')=>({source:'CORE_REVIEW_TASK_PROJECTION',date_basis:basis});
export function fixtureCoverage(state='FULL',brand='a',module='P4',basis='task_created',app='review') {
  return {state,date_basis:basis,missing_scope:state!=='FULL',
    covered_scopes:state==='NOT_CONNECTED'?[]:[{brand_id:brand||'a',module_id:module,application_id:app||'review'}]};
}
export function timingFixture(url:string,data:{timing_state:string}) {
  const q=new URL(url,location.origin).searchParams;
  const brand=q.get('brand_id')??'',module=q.get('module_id')??'';
  return {...data,...sourceFields(),brand_id:brand,application_id:'',module_id:module,from:q.get('from')??'',to:q.get('to'),
    coverage:fixtureCoverage(data.timing_state==='NOT_CONNECTED'?'NOT_CONNECTED':'PARTIAL',brand,module||'P4')};
}
