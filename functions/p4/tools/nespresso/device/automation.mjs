export async function runAutomation(adapter,job,{onRecord,onCheckpoint,onProgress,shouldStop}){
  const page=await adapter.ensureList();
  for(const status of job.selectedStatuses){
    if(job.completedStatuses.includes(status))continue;
    if(shouldStop())break;
    await onCheckpoint(page);
    await adapter.selectStatus(page,status);let pageIndex=0;const signatures=new Set();let stateOk=true;
    while(!shouldStop()){
      await onCheckpoint(page);
      const data=await adapter.pageData(page),signature=JSON.stringify(data.scanKeys||data.entries.map(e=>e.key));
      if(signatures.has(signature))throw Error('分页返回重复商品集合，复查未完成');signatures.add(signature);
      job.scanSummary??={};job.scanSummary[status]??={};job.scanSummary[status][pageIndex+1]=data.entries.length+(data.unsupported?.length||0);
      onProgress(status,pageIndex+1,data.entries.length);
      for(const entry of data.unsupported||[]){const key=status+':'+entry.key;stateOk=false;if(!job.issues.some(i=>i.key===key))job.issues.push({...entry,key,status,message:'列表商品没有可识别的编辑/查看入口，未采集。'});}
      if(!data.entries.length&&!data.unsupported?.length&&!data.empty)throw Error('无法确认当前状态为空，复查未完成');
      for(const entry of data.entries){
        if(shouldStop())break;
        const key=status+':'+entry.key;if(job.processed.includes(key))continue;
        try{
          await onCheckpoint(page);
          const result=await adapter.collectEntry(page,entry,status,pageIndex);await onRecord(result);
          job.processed.push(key);job.issues=job.issues.filter(i=>i.key!==key);
        }catch(e){
          if(shouldStop())break;stateOk=false;
          job.issues=job.issues.filter(i=>i.key!==key);job.issues.push({key,status,productId:entry.productId,marketingId:entry.marketingId,activity:entry.activity,message:e.message});
          // Keep successful records; a broken return to the list prevents further safe clicks.
          if(/返回列表失败|商品已不在当前页|商品标识校验失败|频道校验失败/.test(e.message)||!await adapter.filterFrame(page)){await onCheckpoint(page);throw e;}
        }
        onProgress(status,pageIndex+1,data.entries.length);
        await onCheckpoint(page);
        if(job.productLimit&&job.processed.length>=job.productLimit){job.sampleLimitReached=true;await onCheckpoint(page);return;}
      }
      if(shouldStop())break;
      if(!await adapter.nextPage(page)){
        if(stateOk){job.completedStatuses.push(status);await onCheckpoint(page);}break;
      }
      pageIndex++;
    }
  }
  job.complete=!shouldStop()&&!job.sampleLimitReached&&job.completedStatuses.length===job.selectedStatuses.length&&!job.issues.length;
}
