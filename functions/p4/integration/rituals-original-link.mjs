import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const [python,config,origin,tid,source,result]=process.argv.slice(2);
globalThis.chrome={runtime:{sendNativeMessage(host,message,callback){
 const data=Buffer.from(JSON.stringify(message)),header=Buffer.alloc(4);header.writeUInt32LE(data.length);
 const p=spawnSync(python,['-m','p4.native_host','--config',config,origin],{input:Buffer.concat([header,data]),timeout:15000});
 if(p.status!==0)throw Error(p.stderr.toString());callback(JSON.parse(p.stdout.subarray(4,4+p.stdout.readUInt32LE(0)).toString()));
}}};
const {publishP4Batch}=await import(pathToFileURL(source));
console.log(JSON.stringify(await publishP4Batch('https://weisas-admin.baozun.com/?p4_task='+tid,JSON.parse(readFileSync(result,'utf8')))));
