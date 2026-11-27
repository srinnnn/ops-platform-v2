import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const runtime=path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node');
const require=createRequire(path.join(runtime,'package.json'));
const {Workbook,SpreadsheetFile}=await import(pathToFileURL(require.resolve('@oai/artifact-tool')).href);
let input='';for await(const part of process.stdin)input+=part;
const {headers,rows}=JSON.parse(input);
const book=Workbook.create(),sheet=book.worksheets.add('商品清单'),last=rows.length+1;
const literal=value=>typeof value==='string'&&value.startsWith('=')?"'"+value:value;
sheet.getRange(`A1:L${last}`).values=[headers,...rows.map(row=>row.map(literal))];
sheet.showGridLines=false;
sheet.getRange(`A1:L${last}`).format.font={name:'Microsoft YaHei',size:11,color:'#222222'};
sheet.getRange(`A1:L${last}`).format.verticalAlignment='center';
sheet.getRange(`A1:L${last}`).format.rowHeight=36;
sheet.getRange(`A1:L${last}`).format.wrapText=true;
sheet.getRange('A1:L1').format.fill='#D9D9D9';
sheet.getRange('A1:L1').format.font={name:'Microsoft YaHei',size:11,bold:true,color:'#222222'};
sheet.getRange('A1:L1').format.horizontalAlignment='center';
sheet.getRange('A1:L1').format.rowHeight=30;
const widths=[18,20,36,48,12,12,12,14,20,20,20,36];
for(let i=0;i<12;i++)sheet.getRange(`${String.fromCharCode(65+i)}1:${String.fromCharCode(65+i)}${last}`).format.columnWidth=widths[i];
if(last>1){
  sheet.getRange(`A2:D${last}`).setNumberFormat('@');
  sheet.getRange(`I2:L${last}`).setNumberFormat('@');
  sheet.getRange(`E2:H${last}`).setNumberFormat('0.00');
  for(let row=2;row<=last;row++){
    if(row%2===0)sheet.getRange(`A${row}:L${row}`).format.fill='#F5F5F5';
    // Links stay as editable URL text; long links are displayed on one line.
    sheet.getRange(`D${row}`).format.wrapText=false;
    const units=String(rows[row-2][2]||'').length;
    sheet.getRange(`A${row}:L${row}`).format.rowHeight=Math.max(36,Math.min(90,Math.ceil(units/16)*17+8));
  }
}
sheet.freezePanes.freezeRows(1);
book.recalculate();
await (await SpreadsheetFile.exportXlsx(book)).save(process.argv[2]);
