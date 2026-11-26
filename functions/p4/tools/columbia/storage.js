import {bindP4,confirmP4Bound,finishP4,prepareP4Archive} from './p4-link.js';
import {nativeRoot,openNativeDirectory} from './native-storage.js';
const labels={platform:'后台',brand:'原表',second:'原表2',master:'商品大表'};
const moduleNames={direct:'限时折扣复核',legacy:'限时折扣复核旧模板',membership:'满减满折商品清单',web:'网页日期与参考文案',coupon:'优惠券复核','fixed-price':'一口价活动价格'};
const localTime=()=>new Date().toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}).replace(' ','T')+'+08:00';
let directory,legacyDirectory;
const database=new Promise((resolve,reject)=>{
  const request=indexedDB.open('brand-review-settings',1);
  request.onupgradeneeded=()=>request.result.createObjectStore('settings');
  request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
});
async function setting(key){
  const db=await database;
  return new Promise((resolve,reject)=>{
    const transaction=db.transaction('settings','readonly');
    const request=transaction.objectStore('settings').get(key);
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
}
export async function loadDirectory(){
  legacyDirectory??=await setting('log-directory');
  directory=await nativeRoot();return directory;
}
export async function ensureDirectory(){
  if(!directory)await loadDirectory();return directory;
}
export const directoryName=()=>directory?.displayPath||'工具目录\\日志（本机组件待连接）';
export async function openLogDirectory(handle){await openNativeDirectory(handle||await ensureDirectory());}
async function write(handle,name,value){
  const file=await handle.getFileHandle(name,{create:true});const output=await file.createWritable();
  try{await output.write(value);await output.close();}catch(error){await output.abort().catch(()=>{});throw error;}
}
async function json(handle,name,value){await write(handle,name,JSON.stringify(value,null,2));}
export async function hash(file){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))].map(b=>b.toString(16).padStart(2,'0')).join('');}

export class Task{
  static async create(module,title,files,options){
    const root=await ensureDirectory(),stamp=localTime();const id=stamp.slice(0,19).replace('T','_').replaceAll(':','-')+'_'+(moduleNames[module]||'复核任务')+'_'+crypto.randomUUID().slice(0,8);
    try{await root.getDirectoryHandle(id);throw new Error('任务编号已存在，请重试');}catch(error){if(error.name!=='NotFoundError')throw error;}
    const task=new Task(await root.getDirectoryHandle(id,{create:true}));
    task.manifest={task_id:id,module:title,browser_module:module,software_version:chrome.runtime.getManifest().version+'-browser',started_at:stamp,state:'运行中',inputs:[],options,log_path:task.directory.displayPath};
    try{
      await task.save();await task.event('任务创建',{module:title});
      for(const [role,file]of Object.entries(files)){
        const filename=labels[role]+'_原始快照.xlsx';await write(task.directory,filename,file);
        task.manifest.inputs.push({role,filename:file.name,size:file.size,sha256:await hash(file),snapshot:filename});
      }
      task.manifest.p4_binding=await bindP4('columbia',task.manifest,task.directory);
      await task.save();await prepareP4Archive(task.manifest);await task.event('原始文件快照',{inputs:task.manifest.inputs});return task;
    }catch(error){error.task=task;try{await task.fail(error);error.taskFailureSaved=true;}catch{}throw error;}
  }
  constructor(handle){this.directory=handle;this.queue=Promise.resolve();this.partial={};}
  async confirmP4(){await confirmP4Bound('columbia',this.manifest,this.directory);}
  async save(){await json(this.directory,'任务信息.json',this.manifest);}
  async event(event,detail={}){
    this.queue=this.queue.catch(()=>{}).then(async()=>{
      const entry={time:localTime(),event,detail};
      const handle=await this.directory.getFileHandle('复核日志.jsonl',{create:true});
      const original=await handle.getFile();const output=await handle.createWritable({keepExistingData:true});
      try{await output.seek(original.size);await output.write(JSON.stringify(entry)+'\n');await output.close();}
      catch(error){await output.abort().catch(()=>{});throw error;}
      if(['商品分页采集','使用规则说明采集'].includes(event)&&detail.id){
        this.partial[detail.id]=detail;await json(this.directory,'网页部分采集.json',{collection_complete:false,coupons:Object.values(this.partial)});
      }else if(event==='详情采集'){
        this.partial[detail.record.id]=detail.record;await json(this.directory,'网页部分采集.json',{collection_complete:false,records:Object.values(this.partial)});
      }
    });return this.queue;
  }
  async captured(records,module){
    await json(this.directory,'网页原始记录.json',{captured_at:localTime(),collection_complete:true,[module==='coupon'?'coupons':'records']:records});
    await this.event('完整采集已保存',{records:records.length});
  }
  async finish(result){
    await json(this.directory,'完整结果.json',result);
    await this.event('任务完成',result.summary);
    this.manifest.state=result.summary?.status||'未完成';this.manifest.summary=result.summary;this.manifest.finished_at=localTime();await this.save();
    await finishP4('columbia',this.manifest,this.directory,result);
  }
  async fail(error){
    this.manifest.state='执行失败，未完成复核';this.manifest.error=error.message||String(error);this.manifest.finished_at=localTime();
    try{await this.event('任务失败',{message:this.manifest.error});}finally{await this.save();}
  }
}
export async function history(){
  const roots=[];let nativeError;
  try{roots.push(await ensureDirectory());}catch(error){nativeError=error;}
  legacyDirectory??=await setting('log-directory');
  if(legacyDirectory&&await legacyDirectory.queryPermission({mode:'read'})==='granted')roots.push(legacyDirectory);
  if(!roots.length)throw nativeError||new Error('未找到可读取的日志目录');
  const result=[];
  for(const root of roots)for await(const [name,handle]of root.entries()){
    if(handle.kind!=='directory')continue;
    try{const file=await handle.getFileHandle('任务信息.json');const manifest=JSON.parse((await(await file.getFile()).text()).replace(/^\uFEFF/,''));result.push({name,manifest,handle,legacy:!root.native});}
    catch(error){if(error.name!=='NotFoundError')result.push({name,manifest:{state:'记录读取异常：'+error.message},handle});}
  }
  const seen=new Set();return result.filter(entry=>{const key=[entry.manifest.task_id||entry.name,entry.manifest.started_at,entry.manifest.module].join('|');if(seen.has(key))return false;seen.add(key);return true;}).sort((a,b)=>String(b.manifest.started_at||b.name).localeCompare(String(a.manifest.started_at||a.name)));
}
export async function readResult(handle){const file=await handle.getFileHandle('完整结果.json');return JSON.parse((await(await file.getFile()).text()).replace(/^\uFEFF/,''));}
