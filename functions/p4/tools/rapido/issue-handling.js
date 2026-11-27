export function issueFingerprint(row){return JSON.stringify([row.key,row.sku,row.kind,row.field,row.status,row.expected,row.actual,row.reason,row.source,row.target]);}
export function handledIssue(row,records={}){const item=records[String(row.id)];return row.status!=='一致'&&item?.handled===true&&item.fingerprint===issueFingerprint(row)?item:null;}
export function handlingCounts(rows=[],records={}){const issues=rows.filter(row=>row.status!=='一致'),handled=issues.filter(row=>handledIssue(row,records));return {total:issues.length,handled:handled.length,pending:issues.length-handled.length};}
export function createIssueHandling({persist,notify,onChange}){
  let records={},revision=0,saving=false;
  const show=document.getElementById('show-handled'),summaryBases=new WeakMap();
  show.addEventListener('change',onChange);
  return {
    get records(){return records;},get saving(){return saving;},
    get(row){return handledIssue(row,records);},
    visible(row){return show.checked||!handledIssue(row,records);},
    reset(value={}){records=value||{};revision++;show.checked=false;},
    async set(row,checked){
      if(saving)return;
      const currentRevision=revision;
      const change={id:String(row.id),handled:checked,fingerprint:issueFingerprint(row),time:new Date().toISOString(),reason:'用户确认已解决或按特殊要求不再提醒',key:row.key,sku:row.sku,field:row.field,originalStatus:row.status};
      const next={...records,[String(row.id)]:change};saving=true;notify('正在保存人工处理记录…');for(const input of document.querySelectorAll('[data-issue-toggle]'))input.disabled=true;
      try{
        const result=await persist(next,change);
        if(currentRevision===revision){records=next;notify((checked?'已记录人工处理，本条不再提醒。':'已取消人工处理，本条恢复提醒。')+(result?.cacheWarning?' 磁盘已保存，但浏览器缓存未更新。':''));}
      }catch(error){if(currentRevision===revision)notify('处理记录未保存，本条仍按原状态提醒：'+error.message,true);}
      finally{saving=false;if(currentRevision===revision)onChange();}
    },
    updateSummary(report){
      if(!report)return;
      const counts=handlingCounts(report.results,records),text=document.getElementById('summary-text');
      if(!summaryBases.has(report))summaryBases.set(report,text.textContent);
      if(!counts.total)return;
      const unresolved=(report.results||[]).filter(row=>row.status!=='一致'&&!handledIssue(row,records)),notices=report.notices?.length||0;
      document.getElementById('summary').className='card summary '+(unresolved.some(row=>row.status!=='待确认')?'bad':counts.pending||notices?'wait':'handled');
      document.getElementById('summary-title').textContent=counts.pending?`还有 ${counts.pending} 项待处理`:notices?`明细问题已人工处理，仍有 ${notices} 项整体提示`:'本批问题已人工处理（保留原始核对结果）';
      text.textContent=summaryBases.get(report)+` | 待处理 ${counts.pending} | 已人工处理 ${counts.handled}`;
    }
  };
}
