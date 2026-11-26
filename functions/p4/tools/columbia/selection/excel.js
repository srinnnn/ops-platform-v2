/* Minimal OOXML adapter: reads actual cells rather than unreliable worksheet dimensions. */
(function(root){
  'use strict';
  const nodes=(el,name)=>[...el.getElementsByTagNameNS('*',name)];
  const txt=(el,name)=>nodes(el,name).map(n=>n.textContent).join('');
  function xml(s){const d=new DOMParser().parseFromString(s,'application/xml');if(nodes(d,'parsererror').length)throw new Error('Excel 内部 XML 格式损坏。');return d;}
  const letters=n=>{let s='';for(n++;n;n=Math.floor((n-1)/26))s=String.fromCharCode(65+(n-1)%26)+s;return s;};
  const column=s=>[...s.replace(/\d/g,'')].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)-1;
  async function read(buffer){
    let zip;try{zip=await JSZip.loadAsync(buffer);}catch{throw new Error('无法读取文件。请上传未加密的 .xlsx 文件。');}
    const readXml=async name=>{const f=zip.file(name);if(!f)throw new Error('文件缺少 '+name+'，请重新导出 Excel。');const text=await f.async('string');if(text.length>80000000)throw new Error('工作表内容过大，请拆分文件。');return xml(text);};
    const book=await readXml('xl/workbook.xml');
    const rels=await readXml('xl/_rels/workbook.xml.rels');
    const paths=Object.fromEntries(nodes(rels,'Relationship').filter(n=>n.getAttribute('TargetMode')!=='External').map(n=>[n.getAttribute('Id'),n.getAttribute('Target')]));
    const shared=zip.file('xl/sharedStrings.xml') ? nodes(await readXml('xl/sharedStrings.xml'),'si').map(si=>txt(si,'t')) : [];
    const sheets=nodes(book,'sheet').map(sh=>{const target=paths[sh.getAttribute('r:id')||sh.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships','id')];if(!target)throw new Error('无法定位工作表。');return {name:sh.getAttribute('name'),path:target.startsWith('/')?target.slice(1):'xl/'+target.replace(/^\.\//,'')};});
    return {sheets, async rows(sheet){
      const doc=await readXml(sheet.path), matrix=[];
      for(const row of nodes(doc,'row')) {
        const ri=Number(row.getAttribute('r'))-1;
        if(!Number.isInteger(ri)||ri<0||ri>500000)throw new Error('工作表行号无效或超过50万行，请拆分文件。');
        const values=[];
        for(const cell of nodes(row,'c')) {
          const ci=column(cell.getAttribute('r')||'A1');
          if(ci<0||ci>16383)throw new Error('单元格列号无效。');
          const type=cell.getAttribute('t');
          let value=type==='inlineStr'?txt(cell,'t'):txt(cell,'v');
          if(type==='s')value=shared[Number(value)]??'';
          values[ci]=value;
        }
        matrix[ri]=values;
      }
      return Array.from({length:matrix.length},(_,i)=>matrix[i]||[]);
    }};
  }
  const escape=s=>String(s??'').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  async function write(sheets){
    const zip=new JSZip();
    const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    zip.file('[Content_Types].xml','<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'+sheets.map((s,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')+'</Types>');
    zip.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
    zip.file('xl/workbook.xml',`<workbook xmlns="${ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s,i)=>`<sheet name="${escape(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('')}</sheets></workbook>`);
    zip.file('xl/_rels/workbook.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+sheets.map((s,i)=>`<Relationship Id="rId${i+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join('')+`<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
    zip.file('xl/styles.xml',`<styleSheet xmlns="${ns}"><fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Microsoft YaHei"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF014B7D"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
    sheets.forEach((sheet,i)=>{
      const rows=[sheet.headers,...sheet.rows];
      const height=row=>{
        let lines=1;
        for(const ci of sheet.wrap||[]){
          const width=Math.max(8,(sheet.widths?.[ci]||18)-2);
          const count=String(row[ci]??'').split('\n').reduce((n,line)=>n+Math.max(1,Math.ceil([...line].reduce((w,c)=>w+(c.codePointAt(0)>255?2:1),0)/width)),0);
          lines=Math.max(lines,count);
        }
        return Math.min(409,lines*18+12);
      };
      const data=rows.map((row,ri)=>`<row r="${ri+1}"${ri===0?' ht="28" customHeight="1"':sheet.wrap?.length?' ht="'+height(row)+'" customHeight="1"':''}>`+row.map((v,ci)=>{const ref=letters(ci)+(ri+1),style=ri===0?1:sheet.money?.includes(ci)?2:sheet.wrap?.includes(ci)?4:typeof v==='number'?3:0;return typeof v==='number'&&Number.isFinite(v)?`<c r="${ref}" s="${style}"><v>${v}</v></c>`:`<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escape(v)}</t></is></c>`;}).join('')+'</row>').join('');
      zip.file(`xl/worksheets/sheet${i+1}.xml`,`<worksheet xmlns="${ns}"><dimension ref="A1:${letters(sheet.headers.length-1)}${rows.length}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${sheet.headers.map((h,j)=>`<col min="${j+1}" max="${j+1}" width="${sheet.widths?.[j]||18}" customWidth="1"/>`).join('')}</cols><sheetData>${data}</sheetData><autoFilter ref="A1:${letters(sheet.headers.length-1)}${rows.length}"/></worksheet>`);
    });
    return zip.generateAsync({type:'blob',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',compression:'DEFLATE'});
  }
  root.ExcelIO={read,write};
})(globalThis);
