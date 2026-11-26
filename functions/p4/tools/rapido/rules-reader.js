import {readExcel} from './excel.js?v=season-20261023';
let libraryPromise;
export async function xlsLibrary(){
  if(globalThis.XLSX)return globalThis.XLSX;
  if(!libraryPromise)libraryPromise=new Promise((resolve,reject)=>{
    const script=document.createElement('script');script.src=new URL('./vendor/xlsx.full.min.js',import.meta.url).href;
    script.onload=()=>globalThis.XLSX?resolve(globalThis.XLSX):reject(Error('本地 .xls 读取库未正确加载。'));
    script.onerror=()=>reject(Error('无法加载本地 .xls 读取库，请确认插件文件完整。'));
    document.head.append(script);
  }).catch(error=>{libraryPromise=undefined;throw error;});
  return libraryPromise;
}
const column=n=>{let result='';for(n++;n;n=Math.floor((n-1)/26))result=String.fromCharCode(65+(n-1)%26)+result;return result;};
export function toRuleRecords(sheets){
  return sheets.map(s=>{
    const rows=[];let ncols=0,nrows=0;
    for(let r=0;r<s.rows.length;r++){
      const values={};for(let c=0;c<(s.rows[r]?.length||0);c++){
        const v=s.rows[r][c];if(v==null||v==='')continue;
        values[column(c)+(r+1)]=v;ncols=Math.max(ncols,c+1);
      }
      if(Object.keys(values).length){rows.push(values);nrows=r+1;}
    }
    return {sheet:s.name.trim(),nrows,ncols,rows};
  });
}
export function validateRules(records){
  const required=['颜色编码&规格值','尺码编码&规格值','商品所属分类id'];
  for(const name of required){
    const sheets=records.filter(s=>s.sheet===name);
    if(sheets.length!==1)throw Error(`规则表必须包含唯一的「${name}」工作表。`);
    const cells=Object.assign({},...sheets[0].rows);
    const addresses=Object.keys(cells).filter(k=>Number(k.match(/\d+$/)?.[0])>=(name==='尺码编码&规格值'?4:3));
    if(!addresses.length)throw Error(`规则表「${name}」没有可用的规则数据。`);
  }
  return records;
}
export async function readRuleFile(file){
  if(!/\.(xls|xlsx)$/i.test(file.name))throw Error('规则表请选择 .xls 或 .xlsx 文件。');
  if(file.size>30*1024*1024)throw Error('规则文件超过 30MB，请检查是否选择了正确的文件。');
  let records;
  if(/\.xlsx$/i.test(file.name))records=toRuleRecords(await readExcel(file,{preserveErrors:true}));
  else{
    const XLSX=await xlsLibrary(),bytes=new Uint8Array(await file.arrayBuffer());
    if(bytes[0]!==0xd0||bytes[1]!==0xcf)throw Error('该文件不是标准的旧版 .xls 工作簿，请检查扩展名。');
    const book=XLSX.read(bytes,{type:'array',cellFormula:true,cellDates:false,cellText:false});
    records=book.SheetNames.map(name=>{
      const cells=new Map();let nrows=0,ncols=0;
      for(const [address,cell] of Object.entries(book.Sheets[name])){
        const match=address.match(/^([A-Z]+)(\d+)$/);if(!match||!cell||cell.v==null||cell.v==='')continue;
        const r=Number(match[2]);let c=0;for(const l of match[1])c=c*26+l.charCodeAt(0)-64;
        if(r>300000||c>16384)throw Error('规则工作表尺寸超出可处理范围。');
        if(!cells.has(r))cells.set(r,{});
        const errors={0:'#NULL!',7:'#DIV/0!',15:'#VALUE!',23:'#REF!',29:'#NAME?',36:'#NUM!',42:'#N/A'};
        cells.get(r)[address]=cell.t==='e'?(errors[cell.v]||'#ERROR!'):cell.v;nrows=Math.max(nrows,r);ncols=Math.max(ncols,c);
      }
      return {sheet:name.trim(),nrows,ncols,rows:[...cells].sort((a,b)=>a[0]-b[0]).map(([,row])=>row)};
    });
  }
  validateRules(records);
  const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
  const sha256=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  return {records,name:file.name,sha256,origin:'上传规则表'};
}
