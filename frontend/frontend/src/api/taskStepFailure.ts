// Only an authoritative NOT_APPLIED receipt allows a new operation for the same step.
export class TaskStepNotApplied extends Error {
  constructor(public readonly step:'name'|'notification',public readonly operationId:string){
    super(`任务已创建，但${step==='name'?'任务名称':'任务提醒'}未保存。请重新登记此项，原任务不会再次执行。`);
    this.name='TaskStepNotApplied';
  }
}
