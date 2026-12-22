export type RuntimeMetricState = 'AVAILABLE'|'NO_DATA'|'NOT_CONNECTED'|'UNAVAILABLE'|'PARTIAL';
type Group = 'http'|'gorm';
const sources = {http:'CORE_HTTP_OBSERVATIONS',gorm:'CORE_GORM_OBSERVATIONS'} as const;
const scopes = {http:'CORE_API',gorm:'CORE_GORM'} as const;
const ratioKeys = {http:['success_ratio','client_error_ratio','server_error_ratio'],gorm:['error_ratio']} as const;
const latencyKeys = {http:['p50_ms','p95_ms','p99_ms'],gorm:['p95_ms']} as const;

export function nativeMetricLabel(state:RuntimeMetricState|undefined,group:Group,observation:unknown) {
  if (state==='PARTIAL') return 'Core 已记录 · 部分覆盖 · 延迟为桶上界估算（'+(group==='http'?'Core API':'仅 Core GORM 查询')+'）';
  if (state==='NOT_CONNECTED' && observation) return '所选时段缺少已记录样本';
  return undefined;
}

function observedAt(value:unknown) {
  if (typeof value!=='string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value)) return NaN;
  const ms=Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10)===value.slice(0,10)?ms:NaN;
}

export function observationWindow(value:unknown,group:Group,from:string,to:string):'OBSERVED'|'EMPTY'|undefined {
  const obs=value as Record<string,unknown>|undefined;
  if (!obs || typeof obs!=='object' || Array.isArray(obs) || Object.keys(obs).length!==7 || obs.source!==sources[group] || obs.scope!==scopes[group] || obs.coverage!=='PARTIAL' ||
      obs.percentile_method!=='BUCKET_UPPER_BOUND' || obs.histogram_version!==1) return undefined;
  if (obs.first_observed_at===null && obs.last_observed_at===null) return 'EMPTY';
  const first=observedAt(obs.first_observed_at), last=observedAt(obs.last_observed_at);
  // JS dates lose sub-millisecond precision; compare the remaining fractional digits when needed.
  const fraction=(stamp:unknown)=>typeof stamp==='string'?(stamp.split('.')[1]??'').replace('Z','').padEnd(9,'0'):'';
  const reversed=first>last || (first===last && fraction(obs.first_observed_at)>fraction(obs.last_observed_at));
  if (!Number.isFinite(first) || !Number.isFinite(last) || reversed ||
      first<Date.parse(from+'T00:00:00+08:00') || last>=Date.parse(to+'T00:00:00+08:00')+86400000) return undefined;
  return 'OBSERVED';
}

export function runtimeMetricState(row:Record<string,unknown>|undefined, group:Group, from:string, to:string):RuntimeMetricState|undefined {
  if (!row) return undefined;
  if (!Object.hasOwn(row,'observation') && row.state!=='PARTIAL') {
    return ['AVAILABLE','NO_DATA','NOT_CONNECTED','UNAVAILABLE'].includes(String(row.state))? row.state as RuntimeMetricState : 'UNAVAILABLE';
  }
  const window=observationWindow(row.observation,group,from,to);
  const ratios=ratioKeys[group].map(key=>row[key]);
  const delays=latencyKeys[group].map(key=>row[key]);
  if (row.state==='NOT_CONNECTED') {
    return window==='EMPTY' && ratios.every(v=>v===null) &&
      delays.every(v=>v===null) && (group!=='http'||row.request_count===null)?'NOT_CONNECTED':'UNAVAILABLE';
  }
  if (row.state!=='PARTIAL' || window!=='OBSERVED' ||
      (group==='http' && !(typeof row.request_count==='number' && Number.isSafeInteger(row.request_count) && row.request_count>0)) ||
      !ratios.every(v=>typeof v==='number' && Number.isFinite(v) && v>=0 && v<=1)) return 'UNAVAILABLE';
  // Disjoint HTTP status families can sum to less than one (for example redirects).
  if (group==='http' && ratios.reduce<number>((sum,v)=>sum+Number(v),0)>1+4*Number.EPSILON) return 'UNAVAILABLE';
  let previous=0;
  for (const delay of delays) {
    if (delay===null) {
      previous=Infinity; // A higher percentile cannot return from the overflow bucket.
      continue;
    }
    if (typeof delay!=='number' || !Number.isFinite(delay) || delay<previous) return 'UNAVAILABLE';
    previous=delay;
  }
  return 'PARTIAL';
}
