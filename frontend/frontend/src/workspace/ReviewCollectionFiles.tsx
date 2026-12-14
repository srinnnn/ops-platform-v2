import React from 'react';
import type {ReviewCollection} from '../api/reviewCollections';
import {FileDownload} from './ReviewArchive';

export default function ReviewCollectionFiles({task,actorId}:{task:ReviewCollection;actorId:string}) {
  const phases=([['inputs','原表'],['output','结果包']] as const).map(([phase,label])=>({phase,label,value:task.file_archive?.[phase]}));
  const ids=phases.flatMap(item=>item.value?.files.map(file=>file.file_id)??[]);
  if(new Set(ids).size!==ids.length)return <p role="alert">归档文件引用不一致，暂不提供下载。</p>;
  return <section aria-label="复查报告与证据"><h4>报告与证据</h4>
    <dl>{phases.map(item=><React.Fragment key={item.phase}><dt>{item.label}</dt><dd>
      {item.value?.state==='VERIFIED'&&item.value.files.length===1&&actorId
        ?<FileDownload key={JSON.stringify([actorId,task.task_id,item.value.files[0].file_id])} label={item.label}
          fileId={item.value.files[0].file_id} brandId={task.brand_id} className="dw-button"
          originalSha256={item.phase==='inputs' ? task.standard_sha256 ?? '' : undefined}
          reason={'核对复查任务的'+item.label} storageKey={'portal:review-file:'+JSON.stringify([actorId,task.brand_id,task.application_id,task.task_id,item.value.files[0].file_id])}/>
        :item.value?.state==='PENDING'?'归档结果待核实':'尚无已核验文件'}
    </dd></React.Fragment>)}</dl>
  </section>;
}
