const shanghaiDay = new Intl.DateTimeFormat('sv-SE', { timeZone:'Asia/Shanghai', dateStyle:'short' });
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10) === value;
}
export function executionTiming(params, rows) {
  const from=params.get('from'), to=params.get('to'), brand=params.get('brand_id');
  if ([...params.keys()].some(key=>!['from','to','brand_id'].includes(key)||params.getAll(key).length!==1)
      || !validDate(from)||!validDate(to)||from>to||(brand&&!/^[\w-]{1,128}$/.test(brand))) return null;
  const summary={source:'本机任务的耗时回执'};
  for(const metric of ['execution','delivery']){
    let count=0,mean=0;
    for(const row of rows){
      if(brand && brand!==row.brand)continue;
      const value=row.timing?.[metric+'Ms'];
      const end=Date.parse(row[metric+'FinishedAt'] ?? row.finishedAt);
      if(!Number.isSafeInteger(value)||value<0||!Number.isFinite(end))continue;
      const date=shanghaiDay.format(end);
      if(date<from||date>to)continue;
      count++;mean+=(value-mean)/count;
    }
    summary[metric+'_count']=count;
    summary[metric+'_avg_ms']=count?Math.round(mean):null;
  }
  return summary;
}
