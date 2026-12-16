export const statuses=['草稿','待审核','审核中','审核通过（初审通过）','排期待确认','已排期待发布（终审通过）','异常','已发布设定','活动中'];
export function normalize(v){return String(v??'').normalize('NFKC').toLowerCase().replace(/[\s·]/g,'');}
export function parsePayload(text){
  try{return JSON.parse(text);}catch{}
  const match=text.match(/^[\w.$]+\s*\(([\s\S]*)\)\s*;?\s*$/);
  if(match){try{const value=JSON.parse(match[1]);return value&&typeof value==='object'?value:null;}catch{}}
  return null;
}
