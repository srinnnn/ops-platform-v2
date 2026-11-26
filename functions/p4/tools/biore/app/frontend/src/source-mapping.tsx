import React,{useEffect,useRef,useState} from 'react';
type Data=Record<string,any>;
export const IMPORT_FIELDS:Record<string,string>={item_id:'商品ID',sku_id:'SKU',activity_price:'活动价',official_discount:'官方立减',item_discount:'店铺立减',coupon_discount:'商品券',target_price:'实际到手价',gift:'赠品',label:'商品名称'};
const ABSENT:Record<string,string>={sku_id:'本表没有SKU列（相关项待确认）',official_discount:'本表没有官方立减',item_discount:'本表没有店铺立减',coupon_discount:'本表没有商品券',gift:'本表不送商品固定赠品'};
export function columnValid(column:string){return /^[A-Z]{1,3}$/.test(column)&&[...column].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)<=16384;}
export function sourceDraft(file:Data,sheetName:string,blockId?:string):Data|null{
 const sheet=file.sheets.find((s:Data)=>s.name===sheetName);if(!sheet)return null;
 const options=file.smart_import?.options?.filter((o:Data)=>o.sheet===sheetName)||[];
 const preferred=options.find((o:Data)=>o.block_id===blockId)||(!blockId?options.find((o:Data)=>o.id===file.smart_import?.recommended_id)||(options.length===1?options[0]:null):null);
 const candidates=Object.fromEntries(Object.keys(IMPORT_FIELDS).flatMap(k=>{const cols=[...new Set((sheet.candidates?.[k]||[]).map((x:Data)=>x.column))];return cols.length===1?[[k,cols[0]]]:[];}));
 const headerRows=Object.keys(candidates).flatMap(k=>(sheet.candidates?.[k]||[]).map((x:Data)=>x.header_row));
 const start=headerRows.length?Math.max(...headerRows)+1:2;
 return {id:preferred?.id||sheetName+':manual',sheet:sheetName,block_id:preferred?.block_id||null,
  start_row:preferred?.start_row||Math.min(start,Math.max(1,sheet.max_content_row)),end_row:preferred?.end_row||Math.max(1,sheet.max_content_row),
  columns:{...(preferred?.columns||(options.length>1?{}:candidates))},absent_fields:[],period:sheet.suggested_period||preferred?.period||null};
}
export function mappingBody(file:Data,draft:Data,rows?:number[]){return {artifact_id:file.artifact_id,sheet:draft.sheet,block_id:draft.block_id||null,start_row:Number(draft.start_row),end_row:Number(draft.end_row),
 columns:Object.fromEntries(Object.entries(draft.columns).filter(([,v])=>v)),absent_fields:draft.absent_fields||[],wizard_checked:true,
 blank_discounts_zero:true,blank_gifts_none:true,calculation_confirmed:true,confirmed:true,...(rows?{row_numbers:rows}:{})};}
export function mappingProblems(draft:Data){
 const issues=[];
 if(!draft?.sheet)return ['请先选择工作表'];
 if(!Number.isInteger(Number(draft.start_row))||!Number.isInteger(Number(draft.end_row))||Number(draft.start_row)<1||Number(draft.end_row)<Number(draft.start_row)||Number(draft.end_row)-Number(draft.start_row)>10000)issues.push('请填写正确的商品数据起止行');
 for(const [k,label] of Object.entries(IMPORT_FIELDS)){
  if(draft.absent_fields?.includes(k))continue;
  const col=draft.columns[k];if(!col&&k!=='label')issues.push(label+'未指定列，请填列字母'+(ABSENT[k]?'或明确选择本表没有该项':''));
  else if(col&&!columnValid(col))issues.push(label+'列字母无效，请填写A至XFD范围内的列字母');
 }
 return issues;
}
export function SourceMappingEditor({file,api,disabled=false,onInvalidate,onValidated,onSheetChanged}:{file:Data;api:(p:string,m?:string,b?:any)=>Promise<any>;disabled?:boolean;onInvalidate:()=>void;onValidated:(s:Data)=>void;onSheetChanged?:(o:Data)=>void}){
 const recommended=file.smart_import?.options?.find((o:Data)=>o.id===file.smart_import.recommended_id)?.sheet;
 const first=recommended||(file.sheets.filter((s:Data)=>!s.hidden).length===1?file.sheets.find((s:Data)=>!s.hidden)?.name:'');
 const [draft,setDraft]=useState<Data|null>(()=>first?sourceDraft(file,first):null),[samples,setSamples]=useState<Data>({}),[sampleError,setSampleError]=useState('');
 const [errors,setErrors]=useState<string[]>([]),[warnings,setWarnings]=useState<string[]>([]),[checked,setChecked]=useState(false),[busy,setBusy]=useState(false);const generation=useRef(0);
 const sampleKey=JSON.stringify(draft&&[draft.sheet,draft.start_row,draft.end_row,Object.fromEntries(Object.entries(draft.columns).filter(([,v])=>!!v&&columnValid(String(v))).sort(([a],[b])=>a.localeCompare(b)))]);
 useEffect(()=>()=>{generation.current++;},[]);
 useEffect(()=>{if(draft&&onSheetChanged)onSheetChanged(draft);},[draft?.sheet]);
 useEffect(()=>{let alive=true;setSamples({});setSampleError('');if(!draft||!Number.isInteger(Number(draft.start_row))||Number(draft.start_row)<1||Number(draft.end_row)<Number(draft.start_row))return;
  const columns=Object.fromEntries(Object.entries(draft.columns).filter(([,v])=>!!v&&columnValid(String(v))));
  if(!Object.keys(columns).length)return;
  const timer=setTimeout(()=>{void api('/mappings/column-samples','POST',{artifact_id:file.artifact_id,sheet:draft.sheet,start_row:Number(draft.start_row),end_row:Number(draft.end_row),columns}).then(r=>{if(alive)setSamples(r.columns);}).catch(e=>{if(alive)setSampleError(e.message);});},200);
  return()=>{alive=false;clearTimeout(timer);};},[sampleKey]);
 function change(next:Data|null){generation.current++;setBusy(false);setDraft(next);setChecked(false);setErrors([]);setWarnings([]);onInvalidate();}
 function edit(key:string,value:any){if(draft)change({...draft,[key]:value,block_id:null,id:draft.sheet+':manual'});}
 async function validate(){if(!draft)return;const issues=mappingProblems(draft);setErrors(issues);setChecked(false);if(issues.length)return;
  const current=++generation.current;setBusy(true);try{const preview=await api('/mappings/preview','POST',mappingBody(file,draft));if(current!==generation.current)return;
   setWarnings(preview.validation?.warnings||[]);if(preview.validation?.errors?.length){setErrors(preview.validation.errors);return;}
   setChecked(true);onValidated({file,option:structuredClone(draft),preview,key:file.artifact_id+':'+draft.id});
  }catch(e){if(current===generation.current){setChecked(false);setErrors([e instanceof Error?e.message:String(e)]);}}finally{if(current===generation.current)setBusy(false);}}
 const areas=file.smart_import?.options?.filter((o:Data)=>o.sheet===draft?.sheet)||[];
 return <div className="source-mapping"><h3>1. 选择商品工作表</h3><label className="field">工作表<select aria-label="商品工作表" disabled={disabled||busy} value={draft?.sheet||''} onChange={e=>change(e.target.value?sourceDraft(file,e.target.value):null)}><option value="">请选择工作表</option>{file.sheets.map((s:Data)=><option key={s.name} value={s.name}>{s.name}{s.hidden?'（隐藏工作表）':''}</option>)}</select></label>
 {draft&&<><h3>2. 核对数据列</h3><p>自动识别的列也请核对。没识别到就填写Excel列字母；右侧始终展示从该列读出的前三行内容。</p>{areas.length>1&&<label className="field">工作表里有多个商品区域<select aria-label="商品区域" disabled={disabled||busy} value={draft.block_id||''} onChange={e=>change(e.target.value?sourceDraft(file,draft.sheet,e.target.value):{...draft,block_id:null})}><option value="">按下方列和行手动确定</option>{areas.map((o:Data)=><option key={o.block_id} value={o.block_id}>第{o.start_row}—{o.end_row}行 · 商品ID列{o.columns.item_id||'未识别'}</option>)}</select></label>}
 <div className="form-grid data-row-range"><label>商品数据从第几行开始<input aria-label="商品数据开始行" type="number" min="1" disabled={disabled||busy} value={draft.start_row} onChange={e=>edit('start_row',e.target.value)}/></label><label>商品数据到第几行结束<input aria-label="商品数据结束行" type="number" min="1" disabled={disabled||busy} value={draft.end_row} onChange={e=>edit('end_row',e.target.value)}/></label></div>
 <div className="table-wrap column-mapping"><table><thead><tr><th>要读取的字段</th><th>Excel列</th><th>本表没有该项时明确选择</th><th>该列前三行内容</th><th>当前状态</th></tr></thead><tbody>{Object.entries(IMPORT_FIELDS).map(([k,label])=>{const absent=draft.absent_fields?.includes(k),col=draft.columns[k]||'',valid=!!col&&columnValid(col);return <tr key={k}><th scope="row">{label}{k==='label'&&<small>可不填</small>}</th><td><input aria-label={label+'列'} placeholder="如 A、AB" disabled={disabled||busy||absent} value={col} onChange={e=>{const value=e.target.value.toUpperCase().trim();change({...draft,columns:{...draft.columns,[k]:value},block_id:null,id:draft.sheet+':manual'});}}/></td><td>{ABSENT[k]&&<label className="check"><input type="checkbox" aria-label={'确认'+ABSENT[k]} checked={!!absent} disabled={disabled||busy} onChange={e=>change({...draft,columns:{...draft.columns,[k]:''},absent_fields:e.target.checked?[...draft.absent_fields,k]:draft.absent_fields.filter((x:string)=>x!==k),block_id:null,id:draft.sheet+':manual'})}/>{ABSENT[k]}</label>}</td><td>{absent?<span>{k==='gift'?'按不送商品固定赠品核对':k==='sku_id'?'保留缺SKU，相关项待确认':'按0元参与核对'}</span>:!valid?<span>填写列字母后显示内容</span>:samples[k]?.map((s:Data)=><div key={s.cell} className={s.error?'danger':''}><small>{s.cell}：</small>{s.value??(s.error?'读取失败：'+s.error:'空白')}</div>)||<span>正在读取…</span>}</td><td className={!absent&&!valid&&k!=='label'?'danger':''}>{absent?'你已确认本表没有该项':valid?'已指定'+col+'列':col?'列字母无效':k==='label'?'可不填':'未识别，请填写'}</td></tr>;})}</tbody></table></div>
 {sampleError&&<p className="danger" role="alert">列示例读取失败：{sampleError}</p>}<p>已指定优惠列里的空白按0元，赠品列里的空白按不送商品固定赠品；未指定列不会自动当作没有。</p><h3>3. 校验并读取商品</h3><button disabled={disabled||busy} onClick={()=>void validate()}>{busy?'正在校验…':checked?'重新校验并读取商品':'校验并读取商品'}</button>{checked&&<p className="notice good" role="status">校验通过，请继续核对下方商品清单。</p>}{errors.length>0&&<div className="notice bad" role="alert">{errors.map(x=><p key={x}>{x}</p>)}</div>}{warnings.length>0&&<div className="scope-warning">{warnings.map(x=><p key={x}>{x}</p>)}</div>}</>}
 </div>;
}
