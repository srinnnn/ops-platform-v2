// Execute the original extension task lifecycle against real native processes.
import {spawn,spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const [tool,source,exe,origin,python,config,tid,standard,resultFile,archive]=process.argv.slice(2);
const listeners=[],children=[];
globalThis.location={href:origin+'app.html?p4_task='+tid};
const sessionData=new Map();globalThis.sessionStorage={getItem:key=>sessionData.get(key)||null,setItem:(key,value)=>sessionData.set(key,value)};
globalThis.indexedDB={open(){const req={};queueMicrotask(()=>{req.result={transaction(){return {objectStore(){return {get(){const r={};queueMicrotask(()=>{r.result=undefined;r.onsuccess?.()});return r;}}}}}};req.onsuccess?.()});return req;}};
const durable={};
globalThis.chrome={storage:{local:{get:async()=>({...durable}),set:async v=>Object.assign(durable,v),remove:async k=>{delete durable[k];}}},runtime:{id:origin.split('/')[2],getManifest:()=>({version:'synthetic-integration'}),
  connectNative(host){
    const p=spawn(exe,[origin],{stdio:['pipe','pipe','pipe']});children.push(p);let pending=Buffer.alloc(0);const callbacks=[];
    p.stdout.on('data',data=>{pending=Buffer.concat([pending,data]);while(pending.length>=4&&pending.length>=4+pending.readUInt32LE(0)){const n=pending.readUInt32LE(0),message=JSON.parse(pending.subarray(4,4+n));pending=pending.subarray(4+n);for(const cb of callbacks)cb(message)}});
    return {onMessage:{addListener:cb=>callbacks.push(cb)},onDisconnect:{addListener(){}},postMessage(message){const data=Buffer.from(JSON.stringify(message)),header=Buffer.alloc(4);header.writeUInt32LE(data.length);p.stdin.write(Buffer.concat([header,data]));}};
  },
  sendNativeMessage(host,message,cb){const data=Buffer.from(JSON.stringify(message)),header=Buffer.alloc(4);header.writeUInt32LE(data.length);const p=spawnSync(python,['-m','p4.native_host','--config',config,origin],{input:Buffer.concat([header,data]),timeout:15000});if(p.status!==0)throw Error(p.stderr.toString());cb(JSON.parse(p.stdout.subarray(4,4+p.stdout.readUInt32LE(0)).toString()));}
}};
try{
  const result=JSON.parse(readFileSync(resultFile,'utf8'));
  const file=new File([readFileSync(standard)],'SYNTHETIC.xlsx');
  let task;
  if(tool==='columbia'){
    const {Task}=await import(pathToFileURL(source+'/storage.js'));
    task=await Task.create('legacy','合成活动价',{brand:file},{});
  }else{
    const {DiskTask}=await import(pathToFileURL(source+'/native-records.js'));
    task=await DiskTask.create('price',archive?{price:file,backend:file}:{price:file},{});
  }
  if(!task.manifest.p4_binding)throw Error('ORIGINAL_APP_NOT_BOUND');
  await task.finish(result);
  console.log(JSON.stringify({local_run_id:task.manifest.task_id,platform_task_id:tid}));
}finally{for(const p of children)p.stdin.end();}
