export function validateDateRange(range){
  if(!range||typeof range!=='object')throw Error('请选择报名时间起止日期');
  const valid=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number(s.slice(0,4))>=1900&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
  if(!valid(range.start)||!valid(range.end))throw Error('报名时间日期无效');
  if(range.start>range.end)throw Error('报名开始日期不能晚于结束日期');
  return {start:range.start,end:range.end};
}
