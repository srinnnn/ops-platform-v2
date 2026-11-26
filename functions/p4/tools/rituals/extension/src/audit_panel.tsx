import React,{useEffect,useState} from 'react';
import {native} from './protocol';

type Batch={batch_id:string;at:number;versions:number;runs:number};
type Readout={headers:string[];rows:(string|number)[][];total:number;next_offset:number|null;batches:Batch[];run_count:number;snapshot_seq:number;storage?:{home:string;database:string;exports:string}};
type Files=Record<string,{path:string;sha256:string}>;
const date=(at:number)=>new Date(at*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
export function AuditPanel(){
  const [data,setData]=useState<Readout>(),[selected,setSelected]=useState('all');
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[files,setFiles]=useState<Files>();
  const [fileScope,setFileScope]=useState('');
  const scope=(choice:string):Record<string,unknown>=>choice==='all'?{}:choice==='unassigned'?{unassigned:true}:{batch_id:choice.slice(6)};
  async function load(choice=selected,more=false){
    setBusy(true);setMessage('');
    try{
      const response=await native<Readout>('audit_business',{...scope(choice),limit:50,...(more?{offset:data?.next_offset,snapshot_seq:data?.snapshot_seq}: {})});
      setData(old=>more&&old?{...response,rows:[...old.rows,...response.rows]}:response);
      setSelected(choice);
    }catch(e){setMessage(e instanceof Error?e.message:'历史记录暂时无法读取，请重试');}
    finally{setBusy(false);}
  }
  useEffect(()=>{void load('all');},[]);
  async function exportCsv(all:boolean){
    setBusy(true);setMessage('');setFiles(undefined);
    try{
      const answer=await native<{files:Files;row_count:number}>('export_audit_csv',all?{}:scope(selected));
      setFiles(answer.files);setFileScope(all?'全部批次':selected==='unassigned'?'未归属批次':selected.slice(6));
      setMessage(`已导出 ${answer.row_count} 行。左侧为价格对照，右侧为操作时间、按钮含义和处理结果。`);
    }catch(e){setMessage(e instanceof Error?e.message:'导出失败，请重试');}finally{setBusy(false);}
  }
  async function open(ext:string){
    if(!files?.[ext])return;setBusy(true);
    try{await native('open_audit_file',{path:files[ext].path});}
    catch(e){setMessage(e instanceof Error?e.message:'打开失败，可复制下方路径打开文件');}finally{setBusy(false);}
  }
  async function openFolder(){
    setBusy(true);try{await native('open_audit_folder');}
    catch(e){setMessage(e instanceof Error?e.message:'无法打开目录，请复制下方路径');}finally{setBusy(false);}
  }
  return <section className="audit-manager"><h2>历史价格与操作审计</h2>
    <p>业务使用时自动保存。调阅时直接选择批次，或一键导出全部历史。</p>
    {data?.storage&&<details className="audit-storage"><summary>本机审计存放位置</summary>
      <p>这是当前组件实际读取的位置；同一 Windows 用户的工作进度与历史记录保存在此处。</p>
      <label>审计目录<input readOnly aria-label="本机审计目录" value={data.storage.home} onFocus={e=>e.target.select()}/></label>
      <label>数据库<input readOnly aria-label="本机审计数据库" value={data.storage.database} onFocus={e=>e.target.select()}/></label>
      <button disabled={busy} onClick={()=>void openFolder()}>打开审计目录</button>
    </details>}
    <div className="audit-actions"><button disabled={busy} onClick={()=>void exportCsv(true)}>导出全部批次CSV</button>
      <button className="quiet" disabled={busy} onClick={()=>void load()}>刷新历史记录</button></div>
    <label className="audit-choice">查看范围<select aria-label="查看范围" value={selected} disabled={busy} onChange={e=>void load(e.target.value)}>
      <option value="all">全部批次</option>{data?.batches.map(b=><option key={b.batch_id} value={'batch:'+b.batch_id}>批次 {b.batch_id} · {date(b.at)} · {b.runs} 次核验</option>)}
      <option value="unassigned">尚未提交批次的操作</option>
    </select></label>
    {selected!=='all'&&<button disabled={busy} onClick={()=>void exportCsv(false)}>导出当前范围CSV</button>}
    {data&&<p>本机已保存 {data.batches.length} 个批次、{data.run_count} 次核验。当前范围 {data.total} 行，已显示 {data.rows.length} 行。</p>}
    {busy&&<p role="status">正在处理…</p>}{message&&<p role="status" className="inline-message">{message}</p>}
    {files&&<div className="readout"><strong>{fileScope} · 中文审计表已保存</strong><p>CSV 用表格软件查看；可视化报告可直接查看完整商品名称和操作说明。</p>
      <button disabled={busy} onClick={()=>void open('csv')}>打开CSV</button>{' '}
      <button disabled={busy} onClick={()=>void open('html')}>打开可视化报告</button>
      <details><summary>文件位置</summary>{Object.entries(files).map(([ext,file])=><label key={ext}>{ext.toUpperCase()}<input readOnly aria-label={`${ext.toUpperCase()} 文件路径`} value={file.path} onFocus={e=>e.target.select()}/></label>)}</details>
    </div>}
    {data&&<>
      <p className="audit-explain">同一商品可有多行，每行对应一次操作。整批操作会显示在适用商品旁；价格属于当时保存的核验结果。旧版未记录的点击和修改过程会明确注明。</p>
      {data.rows.length>0?<div className="business-audit-table"><table><thead><tr><th>时间／操作人</th><th>做了什么／按钮含义</th><th>商品及价格</th><th>处理结果</th></tr></thead>
        <tbody>{data.rows.map((row,index)=><tr key={index} className={row[9]==='价格不一致'||String(row[17]).includes('失败')?'audit-row-fail':row[9]==='待处理'?'audit-row-pending':''}>
          <td>{row[13]||'旧版未记录操作时间'}<small>{row[20]||'未记录操作人'} · 批次 {row[21]}</small></td>
          <td><strong>{row[14]}</strong><p>按钮／入口：{row[15]}</p><p>{row[16]}</p>
            {(row[18]||row[19])&&<p>修改前：{row[18]||'未记录'}<br/>修改后：{row[19]||'未记录'}</p>}
            <small>{row[25]}</small></td>
          <td>{row[0]?<><strong>{row[0]}</strong><p>{row[1]}</p><p>{row[3]}</p><p>标准价：{row[2]?`¥${row[2]}`:'—'}<br/>后台价：{row[7]?`¥${row[7]}`:'未采集'}</p><span>{row[9]}</span></>:<span>整批／面板操作</span>}</td>
          <td>{row[17]}</td></tr>)}</tbody></table></div>:<p>当前范围还没有已保存的记录。</p>}
      {data.next_offset!==null&&<button className="quiet" disabled={busy} onClick={()=>void load(selected,true)}>加载更多历史记录</button>}
    </>}
  </section>;
}
