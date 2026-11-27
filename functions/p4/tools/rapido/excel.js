// Native OOXML reader: no network, no macros and no formula evaluation.
const decode=new TextDecoder();
function parseXML(text){const doc=new DOMParser().parseFromString(text,'application/xml');if(doc.getElementsByTagName('parsererror').length)throw Error('Excel XML 内容损坏。');return doc;}
const elements=(node,name)=>Array.from(node.getElementsByTagNameNS('*',name));
export async function readExcel(file,{preserveErrors=false}={}){
  if(!/\.xlsx$/i.test(file.name))throw Error('当前支持 .xlsx 文件，请将旧版 .xls 另存为 .xlsx 后上传。');
  if(file.size>80*1024*1024)throw Error('文件超过 80MB，请缩小导出范围。');
  const bytes=new Uint8Array(await file.arrayBuffer()), view=new DataView(bytes.buffer);let end=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(view.getUint32(i,true)===0x06054b50){end=i;break;}
  if(end<0)throw Error('文件不是有效的 .xlsx 工作簿，或已加密。');
  const count=view.getUint16(end+10,true), entries=new Map();let at=view.getUint32(end+16,true),totalSize=0;
  if(count===65535)throw Error('不支持 ZIP64 工作簿，请另存为普通 .xlsx。');
  for(let i=0;i<count;i++){
    if(view.getUint32(at,true)!==0x02014b50)throw Error('Excel 压缩目录损坏。');
    const size=view.getUint32(at+20,true), inflated=view.getUint32(at+24,true),len=view.getUint16(at+28,true),extra=view.getUint16(at+30,true),comment=view.getUint16(at+32,true),offset=view.getUint32(at+42,true),method=view.getUint16(at+10,true);
    totalSize+=inflated;if(totalSize>300*1024*1024)throw Error('工作簿解压后超过 300MB，请缩小导出范围。');
    entries.set(decode.decode(bytes.slice(at+46,at+46+len)),{size,inflated,offset,method});at+=46+len+extra+comment;
  }
  async function xml(path,optional=false){
    const e=entries.get(path);if(!e){if(optional)return null;throw Error(`工作簿缺少 ${path}。`);}
    const start=e.offset+30+view.getUint16(e.offset+26,true)+view.getUint16(e.offset+28,true),compressed=bytes.slice(start,start+e.size);
    let data;if(e.method===0)data=compressed;else if(e.method===8)data=new Uint8Array(await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());else throw Error('不支持该 Excel 压缩格式。');
    if(data.length!==e.inflated)throw Error('工作簿解压长度异常。');return parseXML(decode.decode(data));
  }
  const book=await xml('xl/workbook.xml'),relations=await xml('xl/_rels/workbook.xml.rels'),shared=await xml('xl/sharedStrings.xml',true);
  const texts=shared?elements(shared,'si').map(n=>elements(n,'t').map(t=>t.textContent).join('')):[];
  const rels=new Map(elements(relations,'Relationship').map(n=>[n.getAttribute('Id'),n.getAttribute('Target')]));
  const sheets=[];
  for(const sheet of elements(book,'sheet')){
    const id=sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships','id'),target=rels.get(id);
    if(!target)throw Error('工作表关系缺失。');
    const path=target.startsWith('/')?target.slice(1):new URL(target,'https://local/xl/').pathname.slice(1),doc=await xml(path),rows=[];
    for(const row of elements(doc,'row')){
      const r=Number(row.getAttribute('r'))-1;if(!Number.isInteger(r)||r<0||r>300000)throw Error('工作表行号异常或超过 30 万行。');
      const values=[];
      for(const cell of elements(row,'c')){
        const address=cell.getAttribute('r')||'', letters=address.match(/^[A-Z]+/i)?.[0];if(!letters)continue;
        let col=0;for(const l of letters.toUpperCase())col=col*26+l.charCodeAt(0)-64;
        const type=cell.getAttribute('t'),v=elements(cell,'v')[0]?.textContent;
        if(type==='e'&&!preserveErrors)throw Error(`${sheet.getAttribute('name')}!${address} 含 Excel 错误值 ${v}。`);
        if(elements(cell,'f').length&&v==null){if(!preserveErrors)throw Error(`${sheet.getAttribute('name')}!${address} 的公式没有缓存结果，请在 Excel 中重算并保存。`);values[col-1]='#未缓存结果';continue;}
        values[col-1]=type==='s'?(texts[Number(v)]??''):type==='inlineStr'?elements(cell,'t').map(n=>n.textContent).join(''):type==='b'?(v==='1'):v==null?'':type==='str'?v:Number.isFinite(Number(v))?Number(v):v;
      }
      rows[r]=values;
    }
    sheets.push({name:sheet.getAttribute('name'),date1904:['1','true'].includes(elements(book,'workbookPr')[0]?.getAttribute('date1904')),rows:Array.from({length:rows.length},(_,i)=>rows[i]||[])});
  }
  return sheets;
}
