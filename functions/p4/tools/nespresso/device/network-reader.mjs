import {parsePayload} from './fields.mjs';
export function trusted(url){try{const u=new URL(url);return u.protocol==='https:'&&/(^|\.)(taobao|tmall|alibaba)\.com$/.test(u.hostname);}catch{return false;}}
export function extractJuRecord(payload){
  const decode=v=>typeof v==='string'?parsePayload(v)||v:v;
  const model=decode(payload?.model),extra=decode(model?.extraData),item=decode(extra?.itemInfo),record=decode(model?.playRecordDetail),detail=decode(record?.detail);
  if(!item||!detail)return null;
  const applied=decode(detail.skuApplyInfoList),skus=decode(item.skuInfoList),itemApply=decode(detail.itemApply);
  return {
    itemId:String(item.itemId||''), marketingId:String(record.juId ?? model.juId ?? ''),
    skus:Array.isArray(skus)?skus.map(({skuId,desc})=>({skuId,desc})):[],
    applied:Array.isArray(applied)?applied.map(({skuId,price})=>({skuId,price})):[],
    hasSingleApply:!!itemApply&&typeof itemApply==='object',
    singlePrice:detail.price??itemApply?.price??null,title:item.title||''
  };
}
export function knownJuRows(snapshot,productId,marketingId){
  const ju=snapshot.ju;if(snapshot.endpoint!=='https://mk.ju.taobao.com/play3/query/record_detail.do'||!ju||ju.itemId!==productId||ju.marketingId!==marketingId)return null;
  if(ju.skus?.length){
    const applied=new Map(ju.applied.map(a=>[String(a.skuId),a]));
    if(applied.size!==ju.applied.length||ju.applied.some(a=>!ju.skus.some(s=>String(s.skuId)===String(a.skuId))))return null;
    const ids=new Set(),rows=[];
    for(const sku of ju.skus){const id=String(sku.skuId||'');if(!id||ids.has(id)||typeof sku.desc!=='string'||!sku.desc.trim())return null;ids.add(id);rows.push({spec:sku.desc.trim(),skuId:id,price:applied.get(id)?.price??null,source:'JSON：skuApplyInfoList.price（已验证接口结构）'});}
    return rows;
  }
  if(ju.hasSingleApply&&!ju.applied.length&&ju.title)return [{spec:ju.title,skuId:'',price:ju.singlePrice,singleSku:true,source:'JSON：itemApply.price（已验证接口结构）'}];
  return null;
}
export class NetworkReader{
  constructor(){this.sequence=0;this.snapshots=[];this.pending=new Map();this.watched=new WeakSet();}
  watch(page){
    if(this.watched.has(page))return;this.watched.add(page);
    page.on('response',response=>{
      const id=++this.sequence;
      const task=(async()=>{
        try{
          if(!trusted(response.url())||/login|passport|security|captcha|auth/i.test(new URL(response.url()).pathname))return;
          if(!['xhr','fetch','script'].includes(response.request().resourceType())||/\.js(?:\?|$)/i.test(response.url()))return;
          const headers=response.headers();if(!/json|javascript|text\/plain/i.test(headers['content-type']||'')||Number(headers['content-length']||0)>5_000_000)return;
          if(new URL(response.url()).origin+new URL(response.url()).pathname!=='https://mk.ju.taobao.com/play3/query/record_detail.do')return;
          const text=await response.text();if(text.length>5_000_000)return;const payload=parsePayload(text);if(!payload)return;
          const ju=/\/play3\/query\/record_detail\.do/.test(response.url())?extractJuRecord(payload):null;if(!ju)return;
          const u=new URL(response.url());this.snapshots.push({id,page,endpoint:u.origin+u.pathname,time:new Date().toISOString(),ju});this.snapshots=this.snapshots.slice(-80);
        }catch{}
      })();this.pending.set(task,{page,id});task.finally(()=>this.pending.delete(task));
    });
  }
  mark(){return this.sequence;}
  async forPage(page,since,{waitMs=250,productId}={}){
    const current=()=>this.snapshots.filter(s=>s.page===page&&s.id>since);
    const ready=current();
    // A completed target response must not wait for analytics or another tab.
    if(productId&&ready.some(s=>s.ju?.itemId===productId))return ready;
    const tasks=[...this.pending].filter(([,meta])=>meta.page===page&&meta.id>since).map(([task])=>task);
    if(tasks.length&&waitMs>0){let timer;try{await Promise.race([Promise.allSettled(tasks),new Promise(r=>timer=setTimeout(r,waitMs))]);}finally{clearTimeout(timer);}}
    return current();
  }
}
