import { useLayoutEffect, useRef } from 'react';
import template from './bape-mapping.html?raw';
import './bape-mapping.css';

type Row = {number:number; values:unknown[]};
type Sheet = {name:string; rows:Row[]};
export type BapeInspection = {sheets:Sheet[]};
type Choices = {sheet:string;header:string;grain:string;code:string;price:string;product:string;manual?:boolean;confirmed?:boolean};
type Mapping = {sheet:string;header_row:number;code_column:number;price_column:number;grain:'PLU'|'SKU';product_column?:number};

const normalize = (name:string) => name.normalize('NFKC').replace(/\s+/g,'').toUpperCase();
const grainFor = (name:string) => {
  const key=normalize(name);
  if (/^(PLU|PLU编码|商品编码\(PLU\)|商品编码PLU|PLUCODE)$/.test(key)) return 'PLU';
  if (/^(SKU|SKU编码|SKU码|SKUCODE)$/.test(key)) return 'SKU';
  return '';
};
const isPrice = (name:string) => /^(目标价|到手价|目标到手价)(\(元\))?$/.test(normalize(name));
const isRatioOrRrp = (name:string) => /%|折扣|折率|RRP|DISCOUNT/.test(normalize(name));
const cell = (value:unknown) => String(value??'').trim();
function letter(n:number){
  let title='';
  for(;n>0;n=Math.floor((n-1)/26)) title=String.fromCharCode(65+(n-1)%26)+title;
  return title;
}
function columns(row?:Row){
  return (row?.values??[]).map((value,i)=>{
    const name=cell(value);
    return {name,id:String(i+1),title:letter(i+1)+' · '+name};
  }).filter(col=>col.name&&!col.name.startsWith('=')&&Number(col.id)<=16384);
}
function suggest(row:Row) {
  const cols=columns(row);
  const codes=cols.filter(c=>grainFor(c.name));
  const prices=cols.filter(c=>isPrice(c.name));
  return {row,codes,prices};
}
function headerFor(sheet:Sheet) {
  const candidates=sheet.rows.map(suggest);
  const pairs=candidates.filter(c=>c.codes.length&&c.prices.length);
  if(pairs.length) return pairs.length===1?pairs[0]:undefined;
  const partial=candidates.filter(c=>c.codes.length||c.prices.length);
  return partial.length===1?partial[0]:undefined;
}
const previewLimit='预览只含前 8 行、前 40 列。超出范围可手动填写。';
function columnNumber(raw:string){
  const text=raw.trim().toUpperCase();
  if(!text)return '';
  if(/^[A-Z]{1,3}$/.test(text))return String([...text].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0));
  return /^[1-9]\d{0,4}$/.test(text)?text:'0';
}

function check(inspection:BapeInspection,choices:Choices):{error:string;mapping?:Mapping} {
  const {sheet,header,grain,code,price,product}=choices;
  const current=inspection.sheets.find(s=>s.name===sheet);
  if(!current||!sheet||Array.from(sheet).length>31)return {error:'请选择包含目标价的工作表。'};
  const row=current.rows.find(r=>String(r.number)===header);
  const headerNumber=Number(header);
  if(choices.manual&&(!/^[1-9]\d{0,2}$/.test(header)||headerNumber>100))return {error:'请填写 1 至 100 之间的表头行号。'};
  if(!row&&!choices.manual||!Number.isInteger(headerNumber)||headerNumber<1||headerNumber>100)
    return {error:'请选择写有列名的表头行。'+previewLimit};
  const cols=columns(row);
  const find=(id:string)=>choices.manual&&(headerNumber>8||Number(id)>40)&&Number(id)>0&&Number(id)<=16384
    ?{name:''}:cols.find(c=>c.id===id);
  const selected=find(code),target=find(price);
  if(choices.manual&&(!selected||!target||product&&!find(product)))return {error:'请填写有列名的有效列，范围为 A 至 XFD（1 至 16384）。'};
  if(!choices.manual&&cols.length<2)return {error:'这一行缺少列名，请切换表头行或工作表。'+previewLimit};
  if(!selected)return {error:'请选择编码列。按商品核验选 PLU，按规格核验选 SKU。'};
  if(!target)return {error:'请选择目标价列，例如「到手价」。请勿选择吊牌价或折扣比例。'};
  if(code===price||product&&(product===code||product===price))return {error:'编码列、目标价列和辅助列不能重复，请分别选择不同的列。'};
  if(grain!=='PLU'&&grain!=='SKU')return {error:'请选择编码类型。按商品核验选 PLU，按规格核验选 SKU。'};
  if(grainFor(selected.name)&&grainFor(selected.name)!==grain||isPrice(selected.name)||isRatioOrRrp(selected.name))
    return {error:'编码列与编码类型不符，请选择对应的 PLU 或 SKU 编码。'};
  if(isRatioOrRrp(target.name)||grainFor(target.name))return {error:'请选择实际核验金额所在的目标价列，例如「到手价」。'};
  if(product){
    const aux=find(product);
    if(grain!=='SKU'||!aux||isRatioOrRrp(aux.name)||isPrice(aux.name)||grainFor(aux.name)==='SKU')
      return {error:'仅按 SKU 核验时可添加商品编码辅助列，请选择 PLU 对应列或取消辅助列。'};
  }
  if(choices.manual&&!choices.confirmed)return {error:'预览范围外的列无法自动核对，请检查原表后勾选确认。'};
  // Keep this order stable. The saved submission hashes the original JSON string.
  return {error:'',mapping:{sheet,header_row:headerNumber,code_column:Number(code),price_column:Number(price),grain,
    ...(product?{product_column:Number(product)}:{})}};
}

export function readBapeMapping(inspection:BapeInspection,fields:FormData){
  const read=(name:string)=>String(fields.get(name)??'');
  if(fields.has('manual'))return check(inspection,{sheet:read('sheet'),header:read('manualHeader'),grain:read('grain'),
    code:columnNumber(read('manualCode')),price:columnNumber(read('manualPrice')),product:columnNumber(read('manualProduct')),
    manual:true,confirmed:fields.has('confirmed')});
  return check(inspection,{sheet:read('sheet'),header:read('header'),grain:read('grain'),code:read('code'),price:read('price'),product:read('product')});
}

function preview(table:HTMLTableElement,rows:Row[],header?:Row,ids:string[]=[]){
  table.replaceChildren();
  const selected=columns(header).filter(c=>ids.includes(c.id)).sort((a,b)=>ids.indexOf(a.id)-ids.indexOf(b.id));
  table.parentElement!.hidden=!header||!selected.length;
  if(!header||!selected.length)return;
  const head=table.createTHead().insertRow();
  for(const title of ['行号',...selected.map(c=>c.title)]){
    const th=document.createElement('th');th.scope='col';th.textContent=title;head.append(th);
  }
  const body=table.createTBody();
  for(const row of rows.filter(r=>r.number>header.number).slice(0,5)){
    const tr=body.insertRow();
    const number=document.createElement('th');number.scope='row';number.textContent=String(row.number);tr.append(number);
    for(const col of selected){
      const value=cell(row.values[Number(col.id)-1]);
      tr.insertCell().textContent=value.startsWith('=')?'公式（请在原表核对）':value||'—';
    }
  }
  if(!body.rows.length){
    const note=body.insertRow().insertCell();
    note.colSpan=selected.length+1;
    note.textContent='预览内没有后续数据行，请核对原表。';
  }
}

export default function BapeMapping({inspection,onMappingChange,busy}:{inspection:BapeInspection;onMappingChange?:(mapping:string)=>void;busy?:boolean}){
  const root=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    // Only the checked-in V24 template is HTML. Workbook values stay plain text.
    const el=root.current!;
    el.innerHTML=template;
    const select=(name:string)=>el.querySelector<HTMLSelectElement>('select[name="'+name+'"]')!;
    const sheet=select('sheet'),header=select('header'),grain=select('grain');
    const code=select('code'),price=select('price'),product=select('product');
    const input=(name:string)=>el.querySelector<HTMLInputElement>('input[name="'+name+'"]')!;
    const manual=input('manual'),confirmed=input('confirmed');
    const manualFields=['manualHeader','manualCode','manualPrice','manualProduct'].map(input);
    const table=el.querySelector<HTMLTableElement>('#wb-sample')!;
    const hint=el.querySelector<HTMLElement>('#wb-hint')!;
    const saved=new Map<string,Choices>();
    const headers=new Map<string,string>();
    const current=()=>inspection.sheets.find(s=>s.name===sheet.value);
    const row=()=>current()?.rows.find(r=>String(r.number)===header.value);
    const key=()=>JSON.stringify([sheet.value,header.value]);

    function refresh(){
      for(const field of [header,code,price,product]){
        field.closest('label')!.hidden=manual.checked||field===product&&grain.value!=='SKU';
        field.disabled=field.closest('label')!.hidden||(field===header?!current()?.rows.length:!row());
      }
      for(const field of [...manualFields,confirmed])
        field.closest('label')!.hidden=field.disabled=!manual.checked||field.name==='manualProduct'&&grain.value!=='SKU';
      grain.disabled=!manual.checked&&!row();
      const choices={sheet:sheet.value,header:header.value,grain:grain.value,code:code.value,price:price.value,product:product.value};
      if(!manual.checked){
        saved.set(key(),{...choices});
        headers.set(sheet.value,header.value);
      }
      if(product.disabled)choices.product='';
      const {error,mapping}=manual.checked?check(inspection,{sheet:sheet.value,grain:grain.value,manual:true,confirmed:confirmed.checked,
        header:manualFields[0].value,code:columnNumber(manualFields[1].value),price:columnNumber(manualFields[2].value),
        product:manualFields[3].disabled?'':columnNumber(manualFields[3].value)}):check(inspection,choices);
      hint.textContent=error||(manual.checked?'已按原表确认，可以发起价格核验。':'请核对下方编码和金额，确认无误后发起价格核验。');
      hint.dataset.invalid=String(Boolean(error));
      preview(table,current()?.rows??[],manual.checked?undefined:row(),[choices.code,choices.price,choices.product]);
      onMappingChange?.(mapping?JSON.stringify(mapping):'');
    }
    function loadColumns(){
      const active=row();
      const cols=columns(active);
      for(const field of [code,price,product]){
        const prompt=field===code?'请选择编码列':field===price?'请选择目标价列':'不使用辅助列';
        field.replaceChildren(new Option(prompt,''),...cols.map(c=>new Option(c.title,c.id)));
      }
      const prior=saved.get(key());
      const found=active&&suggest(active);
      const uniqueCode=found?.codes.length===1?found.codes[0]:undefined;
      grain.value=prior?.grain??grainFor(uniqueCode?.name??'');
      code.value=prior?.code??uniqueCode?.id??'';
      price.value=prior?.price??(found?.prices.length===1?found.prices[0].id:'');
      product.value=prior?.product??'';
      refresh();
    }
    function loadSheet(){
      const active=current();
      header.replaceChildren(new Option('请选择表头行',''),...(active?.rows??[]).map(r=>{
        const labels=columns(r).slice(0,3).map(c=>c.name.slice(0,18));
        return new Option('第 '+r.number+' 行 · '+(labels.join(' / ')||'没有列名'),String(r.number));
      }));
      header.value=active?(headers.get(active.name)??String(headerFor(active)?.row.number??'')):'';
      loadColumns();
    }
    sheet.replaceChildren(new Option('请选择工作表',''),...inspection.sheets.map(s=>new Option(s.name,s.name)));
    const clear=inspection.sheets.filter(s=>{const match=headerFor(s);return match?.codes.length&&match.prices.length;});
    if(inspection.sheets.length===1)sheet.value=inspection.sheets[0].name;
    else if(clear.length===1)sheet.value=clear[0].name;

    function change(event:Event){
      if(event.target!==confirmed)confirmed.checked=false;
      if(event.target===sheet){
        for(const field of manualFields)field.value='';
        return loadSheet();
      }
      if(event.target===manual&&!manual.checked)return loadColumns();
      if(manual.checked)return refresh();
      if(event.target===header)return loadColumns();
      const cols=columns(row());
      if(event.target===code){
        const known=grainFor(cols.find(c=>c.id===code.value)?.name??'');
        if(known)grain.value=known;
      }
      if(event.target===grain){
        const selected=cols.find(c=>c.id===code.value);
        const matching=cols.filter(c=>grain.value&&grainFor(c.name)===grain.value);
        if(!selected||grainFor(selected.name)&&grainFor(selected.name)!==grain.value)
          code.value=matching.length===1?matching[0].id:'';
      }
      refresh();
    }
    el.addEventListener('change',change);
    function edit(event:Event){if(manualFields.includes(event.target as HTMLInputElement))change(event);}
    el.addEventListener('input',edit);
    loadSheet();
    return ()=>{el.removeEventListener('change',change);el.removeEventListener('input',edit);};
  },[inspection,onMappingChange]);
  return <div className="bape-mapping" ref={root} inert={busy}/>;
}
