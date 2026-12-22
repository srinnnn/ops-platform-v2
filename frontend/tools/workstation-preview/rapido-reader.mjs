import {randomUUID} from 'node:crypto';

// Only the launcher knows the reader capability. One outstanding request,
// bound to both activity and run, independent of the workbench's browser session.
export function createReader() {
  const key=randomUUID();
  let channel,job;
  function close(){
    job?.finish(null);
    channel?.end();
    channel=null;
  }
  async function handleReader(req,res,origin) {
    const listen=req.url==='/__rapido/listen';
    if(!listen && req.url!=='/__rapido/result')return false;
    const finish=code=>{res.writeHead(code);res.end();return true;};
    if(req.method!=='POST'||req.headers.origin!==origin||req.headers['x-rapido-reader']!==key)
      return finish(403);
    if(listen){
      if(channel)return finish(409);
      channel=res;
      res.on('close',()=>{if(channel===res)close();});
      res.writeHead(200,{'Content-Type':'application/x-ndjson'});
      res.flushHeaders();
      return true;
    }
    if(!job||req.headers['content-type']!=='application/json')return finish(409);
    const current=job;
    try {
      const chunks=[];
      let size=0;
      for await(const chunk of req){
        if((size+=chunk.length)>32*1024*1024)return finish(413);
        chunks.push(chunk);
      }
      const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(job!==current||current.id!==data.id||current.run!==data.run)return finish(409);
      current.finish(data.failed?null:data.result);
      return finish(204);
    } catch {return finish(400);}
  }
  function collect(id,run,res) {
    if(job || !channel || channel.destroyed || res.destroyed)return null;
    return new Promise(resolve=>{
      const cancel=()=>{
        if(channel&&!channel.destroyed&&!channel.writableEnded)
          channel.write(JSON.stringify({id,run,cancel:true})+'\n');
        finish(null);
      };
      const timer=setTimeout(cancel,125000);
      function finish(value){
        clearTimeout(timer);
        res.off('close',cancel);
        job=null;
        resolve(value);
      }
      job={id,run,finish};
      res.once('close',cancel);
      channel.write(JSON.stringify({id,run})+'\n');
    });
  }
  return {key,handleReader,collect,close,connected:()=>!!channel&&!channel.destroyed};
}

export function sampleReader(samples) {
  return {collect(id){
    const list=samples[id];
    if(!Array.isArray(list))return null;
    return list.length>1 ? list.shift() : list[0];
  }};
}
