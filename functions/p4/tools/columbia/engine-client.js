let worker;
let sequence=0;
const pending=new Map();
export function callEngine(request,files={}){
  worker??=new Worker(new URL('./engine-worker.js',import.meta.url),{type:'module'});
  worker.onmessage=({data})=>{
    const item=pending.get(data.id);if(!item)return;
    pending.delete(data.id);if(data.error){const error=new Error(data.error);error.detail=data.detail;item.reject(error);}else item.resolve(data.result);
  };
  worker.onerror=event=>{for(const item of pending.values())item.reject(new Error(event.message||'本地引擎启动失败'));pending.clear();};
  return (async()=>{
    const entries=await Promise.all(Object.entries(files).map(async([role,file])=>({role,bytes:await file.arrayBuffer()})));
    const id=++sequence;
    return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});worker.postMessage({id,request,files:entries});});
  })();
}
