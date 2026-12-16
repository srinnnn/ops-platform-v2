import {normalize} from './fields.mjs';
export function scopeList(data,query,status){
  const raw=[...data.entries,...(data.unsupported||[])];
  const models=query?.models||[];
  if(Number.isInteger(query?.count)&&raw.length!==query.count)return null;
  // Real responses carry both identifiers. Check the full page before filtering.
  const identified=models.length>0&&models.every(m=>m.itemId&&m.juId);
  if(identified){
    const keys=models.map(m=>String(m.itemId)+':'+String(m.juId));
    if(new Set(keys).size!==keys.length||new Set(raw.map(e=>e.key)).size!==raw.length)return null;
    if(raw.length!==keys.length||raw.some(e=>!keys.includes(e.key)))return null;
  }
  const mismatched=status&&data.entries.some(e=>normalize(e.statusText)!==normalize(status));
  if(!mismatched)return {...data,scanKeys:raw.map(e=>e.key)};
  // Some backend states return an unfiltered page. Only accept it if every
  // row is tied to a fresh response with an explicit matching status label.
  if(!identified||models.some(m=>typeof m.statusName!=='string'||!m.statusName))return null;
  const byKey=new Map(models.map(m=>[String(m.itemId)+':'+String(m.juId),m]));
  if(data.entries.some(e=>normalize(e.statusText)!==normalize(byKey.get(e.key)?.statusName)))return null;
  const matches=e=>normalize(byKey.get(e.key)?.statusName)===normalize(status);
  const entries=data.entries.filter(matches),unsupported=(data.unsupported||[]).filter(matches);
  return {...data,entries,unsupported,empty:entries.length===0&&unsupported.length===0,scanKeys:raw.map(e=>e.key),locallyFiltered:true};
}
