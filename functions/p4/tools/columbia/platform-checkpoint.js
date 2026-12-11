import {Collector} from './collector.js';

// Raw checkpoints stay isolated from standalone tool history and business calculations.
export class PlatformCapture{
  constructor(context,{event=async()=>{},stopped=()=>false,confirm=async()=>{},storage=chrome.storage.local,CollectorType=Collector}={}){
    if(context.tool!=='columbia'||!['web','coupon'].includes(context.operation)||!/^[A-Za-z0-9_-]{1,128}$/.test(context.task_id)||!/^[a-f0-9]{64}$/.test(context.standard_sha256))throw Error('采集任务归属不一致');
    this.context=context;this.event=event;this.stopped=stopped;this.confirm=confirm;this.storage=storage;this.CollectorType=CollectorType;
    this.key='p4.columbia.capture.'+context.task_id+'.'+context.standard_sha256;
  }
  async load(){
    if(this.state)return this.state;
    const saved=(await this.storage.get(this.key))[this.key];
    if(saved&&(saved.task_id!==this.context.task_id||saved.standard_sha256!==this.context.standard_sha256||saved.operation!==this.context.operation))throw Error('采集检查点归属不一致');
    this.state=saved||{task_id:this.context.task_id,standard_sha256:this.context.standard_sha256,operation:this.context.operation,details:{},coupons:{},partial_coupons:{},events:[],records:[],collection_complete:false,upload_state:'NOT_SENT'};
    if(this.state.upload_state==='SENDING'){this.state.upload_state='UNKNOWN';await this.save();}
    return this.state;
  }
  async save(){await this.storage.set({[this.key]:structuredClone(this.state)});}
  check(){if(this.stopped())throw Error('采集已停止，原始记录已保留，请从原任务继续');}
  async collect(tabId){
    await this.load();this.check();await this.confirm();
    if(this.state.collection_complete)return structuredClone(this.state.records);
    const owner=this,Base=this.CollectorType;
    class ResumableCollector extends Base{
      async invoke(action,args={}){
        owner.check();
        if(action==='web.detail'&&Object.hasOwn(owner.state.details,args.name))return structuredClone(owner.state.details[args.name]);
        const result=await super.invoke(action,args);
        if(action==='web.detail'){owner.state.details[args.name]=structuredClone(result);await owner.save();}
        return result;
      }
      async products(selected){
        const previous=owner.state.coupons[selected.id];
        if(previous?.complete===true)return structuredClone(previous);
        const result=await super.products(selected);
        if(result?.complete!==true)throw Error('优惠券尚未完整采集');
        owner.state.coupons[selected.id]=structuredClone(result);delete owner.state.partial_coupons?.[selected.id];await owner.save();return result;
      }
    }
    const collector=new ResumableCollector(tabId,async(name,detail={})=>{
      if(detail.id&&Array.isArray(detail.products)){this.state.partial_coupons??={};this.state.partial_coupons[detail.id]=structuredClone(detail);}
      this.state.events.push({at:new Date().toISOString(),name,detail:{id:detail.id,index:detail.index,total:detail.total,pages:detail.pages}});
      this.state.events=this.state.events.slice(-100);
      await this.save();await this.event(name,detail);
    },()=>this.check(),this.confirm);
    try{
      const records=await collector[this.context.operation==='coupon'?'coupons':'web']();this.check();
      if(!Array.isArray(records)||!records.length||this.context.operation==='coupon'&&records.some(r=>r.complete!==true))throw Error('尚未取得完整采集记录');
      this.state.records=structuredClone(records);this.state.collection_complete=true;this.state.error=null;await this.save();return records;
    }catch(error){this.state.error=error.message;await this.save();throw error;}
  }
  async upload(submit){
    await this.load();this.check();await this.confirm();
    if(this.state.upload_state==='VERIFIED')return structuredClone(this.state.receipt);
    if(this.state.upload_state!=='NOT_SENT')throw Error('上次上传结果未确认，请回原任务协调，不能自动重传');
    if(this.state.collection_complete!==true||!this.state.records.length)throw Error('采集尚未完整结束，不能上传');
    this.state.upload_state='SENDING';await this.save();
    try{
      const receipt=await submit(this.context,{collection_complete:true,records:this.state.records});
      this.state.receipt=receipt;this.state.upload_state='VERIFIED';await this.save();return receipt;
    }catch(error){this.state.upload_state='UNKNOWN';this.state.error=error.message;await this.save();throw error;}
  }
}
