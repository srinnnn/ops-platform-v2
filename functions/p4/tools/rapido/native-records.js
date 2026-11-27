import {bindP4,confirmP4Bound,finishP4,prepareP4Archive} from './p4-link.js';
import {nativeRoot,openNativeDirectory,NativeDirectory} from './native-storage.js';
export const MODULES={price:'调价复核',pre:'上架前商品信息复核',post:'上架后导出复核',coupon:'优惠券复核',generate:'商品信息生成'};
const labels={brand:'品牌',original:'原始',rules:'规则',backend:'后台',listing:'上架',commission:'分销',follow:'跟随',price:'调价'};
const localTime=()=>new Date().toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}).replace(' ','T')+'+08:00';
export const isExtension=()=>!!globalThis.chrome?.runtime?.id;
async function write(directory,name,value,append=false){
  const handle=await directory.getFileHandle(name,{create:true}),size=append?(await handle.getFile()).size:0,output=await handle.createWritable({keepExistingData:append});
  try{if(append)await output.seek(size);await output.write(value);await output.close();}catch(error){await output.abort().catch(()=>{});throw error;}
}
const json=(directory,name,value)=>write(directory,name,JSON.stringify(value,null,2));
export class DiskTask{
  constructor(directory,manifest){this.directory=directory;this.manifest=manifest;this.queue=Promise.resolve();}
  static async create(module,files={},options={},snapshot){
    const root=await nativeRoot(),stamp=localTime(),id=stamp.slice(0,19).replace('T','_').replaceAll(':','-')+'_'+MODULES[module]+'_'+crypto.randomUUID().slice(0,8);
    try{await root.getDirectoryHandle(id);throw new Error('任务编号已存在，请重新开始，原任务不会被覆盖。');}catch(error){if(error.name!=='NotFoundError')throw error;}
    const directory=await root.getDirectoryHandle(id,{create:true}),task=new DiskTask(directory,{task_id:id,module:MODULES[module],browser_module:module,software_version:chrome.runtime.getManifest().version,started_at:stamp,state:'运行中',inputs:[],options,log_path:directory.displayPath});
    try{
      await task.save();await task.event('任务创建');
      for(const [role,file] of Object.entries(files)){
        if(!file)continue;
        const name=(labels[role]||role)+'_原始快照'+(/\.xls$/i.test(file.name)?'.xls':'.xlsx');
        const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))].map(n=>n.toString(16).padStart(2,'0')).join('');
        await write(directory,name,file);task.manifest.inputs.push({role,filename:file.name,size:file.size,sha256:hash,snapshot:name});
      }
      if(snapshot)await json(directory,'输入数据快照.json',snapshot);
      task.manifest.p4_binding=await bindP4('rapido',task.manifest,task.directory);
      await task.save();await prepareP4Archive(task.manifest);return task;
    }catch(error){await task.fail(error).catch(()=>{});throw error;}
  }
  static from(saved){return new DiskTask(new NativeDirectory([saved.task_id],saved.log_path),saved);}
  async confirmP4(){await confirmP4Bound('rapido',this.manifest,this.directory);}
  save(){return json(this.directory,'任务信息.json',this.manifest);}
  event(event,detail={}){const result=this.queue.then(()=>write(this.directory,'复核日志.jsonl',JSON.stringify({time:localTime(),event,detail})+'\n',true));this.queue=result.catch(error=>{this.logError=error;});return result;}
  async captured(records,complete=false){await json(this.directory,complete?'网页原始记录.json':'网页部分采集.json',{captured_at:localTime(),collection_complete:complete,records});}
  async finish(result){await this.queue;if(this.logError)throw this.logError;await json(this.directory,'完整结果.json',result);await this.event('任务完成',{counts:result.report?.counts||result.summary});this.manifest.state='已完成';this.manifest.finished_at=localTime();await this.save();await finishP4('rapido',this.manifest,this.directory,result);}
  async checkpoint(result){await this.queue;if(this.logError)throw this.logError;await json(this.directory,'完整结果.json',result);this.manifest.state=result.mode==='done'?'读取完成，人工复核结果见完整结果':'读取中或已暂停';await this.save();}
  async saveHandling(result,change){await this.queue;await this.event('明细人工处理',{...change,persistence:'最终状态以完整结果.json的 issueHandling 为准'});await json(this.directory,'完整结果.json',result);}
  async fail(error){this.manifest.state='执行失败，未完成复核';this.manifest.error=error.message||String(error);this.manifest.finished_at=localTime();try{await this.event('任务失败',{message:this.manifest.error});}finally{await this.save();}}
}
export async function diskHistory(module){
  const root=await nativeRoot(),entries=[];
  for await(const [,directory]of root.entries()){
    if(directory.kind!=='directory')continue;
    try{const manifest=JSON.parse(await(await(await directory.getFileHandle('任务信息.json')).getFile()).text());if(manifest.browser_module===module||module==='pre'&&manifest.browser_module==='generate')entries.push(manifest);}catch(error){if(error.name!=='NotFoundError')entries.push({module:MODULES[module],state:'记录读取异常：'+error.message,log_path:directory.displayPath,task_id:directory.name,unreadable:true});}
  }
  return entries.sort((a,b)=>String(b.started_at||b.task_id).localeCompare(String(a.started_at||a.task_id)));
}
export async function readDiskResult(manifest){return JSON.parse(await(await(await DiskTask.from(manifest).directory.getFileHandle('完整结果.json')).getFile()).text());}
export async function openDiskFolder(manifest){await openNativeDirectory(manifest?DiskTask.from(manifest).directory:await nativeRoot());}
export function initNativePanel(){
  const dialog=document.getElementById('logs-dialog'),logs=document.getElementById('logs');
  const line=document.createElement('p');line.id='native-log-status';line.className='hint';logs.before(line);
  const open=document.createElement('button');open.textContent='打开日志文件夹';open.id='open-native-logs';logs.before(open);
  async function check(){if(!isExtension()){line.textContent='网页预览：本机日志组件需在浏览器扩展中连接。';open.disabled=true;return;}try{const root=await nativeRoot();line.textContent='日志组件已连接 · 自动保存到：'+root.displayPath;open.disabled=false;}catch(error){line.textContent=error.message+'；请运行解压目录中的 Install.cmd。';open.disabled=true;}}
  open.onclick=()=>openDiskFolder().catch(error=>line.textContent=error.message);
  new MutationObserver(()=>{if(dialog.open)void check();}).observe(dialog,{attributes:true,attributeFilter:['open']});void check();
}
