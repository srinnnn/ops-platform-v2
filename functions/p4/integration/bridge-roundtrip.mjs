import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const [python,config,origin,taskJSON,bridgePath]=process.argv.slice(2);
const task=JSON.parse(taskJSON);
const runtime={sendNativeMessage(host,message,callback){
  if(host!=='com.ops.p4.agent')throw Error('WRONG_HOST');
  const raw=Buffer.from(JSON.stringify(message)),header=Buffer.alloc(4);header.writeUInt32LE(raw.length);
  const p=spawnSync(python,['-m','p4.native_host','--config',config,origin],{input:Buffer.concat([header,raw]),timeout:15000});
  if(p.status!==0)throw Error(p.stderr.toString());
  const n=p.stdout.readUInt32LE(0);callback(JSON.parse(p.stdout.subarray(4,4+n).toString()));
}};
const {persistP4Result}=await import(pathToFileURL(bridgePath));
const result={...task,complete:true,outcome:'PASS',details:{scope:'SYNTHETIC_ONLY'}};
const receipt=await persistP4Result(task,result,runtime);
if(!receipt.persisted)throw Error('NOT_PERSISTED');
console.log(JSON.stringify(receipt));
