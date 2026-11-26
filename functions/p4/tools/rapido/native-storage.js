const HOST='com.rapido.review.logs',CHUNK=128*1024;
let port,sequence=0;const pending=new Map();
function connect(){
  if(port)return port;
  const channel=chrome.runtime.connectNative(HOST);port=channel;
  channel.onMessage.addListener(message=>{const item=pending.get(message.id);if(!item)return;pending.delete(message.id);clearTimeout(item.timer);if(message.error){const error=new Error(message.error);error.name=message.name||'NativeLogError';item.reject(error);}else item.resolve(message.result);});
  channel.onDisconnect.addListener(()=>{const reason=chrome.runtime.lastError?.message||'连接已关闭';if(port===channel)port=null;for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error('本机日志组件未就绪：'+reason+'。请完成日志组件配置后重试；本次未形成复核结论。'));}pending.clear();});
  return channel;
}
async function rpc(op,path=[],values={}){
  const channel=connect(),id=++sequence;
  return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(new Error('本机日志组件响应超时，未确认保存成功'));},30000);pending.set(id,{resolve,reject,timer});try{channel.postMessage({id,op,path,...values});}catch(error){clearTimeout(timer);pending.delete(id);reject(error);}});
}
function base64(bytes){let value='';for(let i=0;i<bytes.length;i+=8192)value+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(value);}
class NativeWritable {
  constructor(path,token){this.path=path;this.token=token;this.closed=false;}
  check(){if(this.closed)throw new Error('写入已结束');}
  async write(value){this.check();const blob=value instanceof Blob?value:new Blob([value]);for(let offset=0;offset<blob.size;offset+=CHUNK){const bytes=new Uint8Array(await blob.slice(offset,offset+CHUNK).arrayBuffer());await rpc('write',this.path,{token:this.token,data:base64(bytes)});}}
  async seek(offset){this.check();await rpc('seek',this.path,{token:this.token,offset});}
  async close(){this.check();await rpc('commit',this.path,{token:this.token});this.closed=true;}
  async abort(){if(this.closed)return;try{await rpc('abort',this.path,{token:this.token});}finally{this.closed=true;}}
}
class NativeFile {
  constructor(path){this.path=path;this.name=path.at(-1);this.kind='file';}
  async getFile(){const info=await rpc('file',this.path),parts=[];for(let offset=0;offset<info.size;offset+=CHUNK){const chunk=await rpc('read',this.path,{offset,count:CHUNK});if(chunk.size!==info.size)throw new Error('读取期间记录文件发生变化，请重新打开');parts.push(Uint8Array.from(atob(chunk.data),c=>c.charCodeAt(0)));}return new File(parts,this.name);}
  async createWritable(options={}){const result=await rpc('begin',this.path,{keep:!!options.keepExistingData});return new NativeWritable(this.path,result.token);}
}
export class NativeDirectory {
  constructor(path=[],displayPath=''){this.path=path;this.name=path.at(-1)||'日志';this.kind='directory';this.displayPath=displayPath;this.native=true;}
  async queryPermission(){return 'granted';}
  async requestPermission(){return 'granted';}
  async getDirectoryHandle(name,options={}){const path=[...this.path,name];await rpc('directory',path,{create:!!options.create});return new NativeDirectory(path,this.displayPath+'\\'+name);}
  async getFileHandle(name,options={}){const path=[...this.path,name];await rpc('file',path,{create:!!options.create});return new NativeFile(path);}
  async *entries(){let offset=0;while(true){const batch=await rpc('entries',this.path,{offset});for(const entry of batch.entries)yield [entry.name,entry.kind==='directory'?new NativeDirectory([...this.path,entry.name],this.displayPath+'\\'+entry.name):new NativeFile([...this.path,entry.name])];if(!batch.more)return;offset+=batch.entries.length;}}
}
export async function nativeRoot(){const info=await rpc('ping');if(info.protocol!==1)throw new Error('本机日志组件版本不兼容，请更新组件');return new NativeDirectory([],info.root);}
export async function openNativeDirectory(directory){if(!directory?.native)throw new Error('这是旧版授权目录，只能在原目录中手动打开；记录仍可只读查看');await rpc('open',directory.path);}
