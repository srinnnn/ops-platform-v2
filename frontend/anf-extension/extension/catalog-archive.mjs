// Verify the transfer container before reporting collection_complete. Only P4
// opens the workbooks and checks their rows and business meaning.
const check=ok=>{if(!ok)throw Error('CATALOG_ARCHIVE');};
const crcTable=Uint32Array.from({length:256},(_,byte)=>{
  for(let bit=0;bit<8;bit++)byte=(byte>>>1)^((byte&1)?0xedb88320:0);
  return byte;
});

async function checkBytes(compressed,method,size,expected){
  let stream=new Blob([compressed]).stream();
  if(method===8)stream=stream.pipeThrough(new DecompressionStream('deflate-raw'));
  let crc=0xffffffff,received=0;
  const reader=stream.getReader();
  try {
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      received+=value.length;
      check(received<=size);
      for(const byte of value)crc=(crc>>>8)^crcTable[(crc^byte)&255];
    }
  } finally {await reader.cancel().catch(()=>{});}
  check(received===size && ((~crc)>>>0)===expected);
}

// Other catalogs keep their original transport limit.
export const verifyCatalogArchive=(bytes,parts)=>verifyArchive(bytes,parts,10);
export const verifyBapeArchive=(bytes,parts)=>verifyArchive(bytes,parts,64);

async function verifyArchive(bytes,expectedParts,limitMiB){
  try {
    check(bytes instanceof Uint8Array && bytes.length>=22 && bytes.length<=limitMiB*1024*1024 &&
      Number.isInteger(expectedParts) && expectedParts>=1 && expectedParts<=20);
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    const u16=n=>view.getUint16(n,true),u32=n=>view.getUint32(n,true);
    let end=bytes.length-22;
    const first=Math.max(0,end-65535);
    while(end>=first && (u32(end)!==0x06054b50 || end+22+u16(end+20)!==bytes.length))end--;
    check(end>=first && u32(end+4)===0 && u16(end+8)===expectedParts && u16(end+10)===expectedParts);
    const directory=u32(end+16);
    check(directory+u32(end+12)===end);
    const names=new Set(), members=[];
    let pos=directory,total=0;
    for(let index=0;index<expectedParts;index++){
      check(pos+46<=end && u32(pos)===0x02014b50 && u16(pos+34)===0);
      const flags=u16(pos+8),method=u16(pos+10),crc=u32(pos+16);
      const packed=u32(pos+20),size=u32(pos+24),length=u16(pos+28);
      const attrs=u32(pos+38),local=u32(pos+42);
      check(!(flags&1) && [0,8].includes(method) && !(attrs&16) && [0,8].includes(attrs>>>28));
      total+=size;
      check(packed>0 && size>0 && size<=128*1024*1024 && total<=512*1024*1024);
      const raw=bytes.subarray(pos+46,pos+46+length);
      const name=new TextDecoder('utf-8',{fatal:true}).decode(raw).normalize('NFC').toLowerCase();
      check(/^[^<>:"/\\|?*\p{C}]+\.xlsx$/u.test(name) && !names.has(name));
      names.add(name);
      pos+=46+length+u16(pos+30)+u16(pos+32);
      check(local+30<=directory && u32(local)===0x04034b50 && u16(local+6)===flags &&
        u16(local+8)===method && u16(local+26)===length && raw.every((b,i)=>b===bytes[local+30+i]));
      const start=local+30+length+u16(local+28);
      let next=start+packed;
      if(flags&8){
        const descriptor=next+(u32(next)===0x08074b50?4:0);
        check(u32(descriptor)===crc && u32(descriptor+4)===packed && u32(descriptor+8)===size);
        next=descriptor+12;
      }else check(u32(local+14)===crc && u32(local+18)===packed && u32(local+22)===size);
      check(next<=directory);
      members.push({local,start,next,packed,method,size,crc});
    }
    check(pos===end);
    let cursor=0;
    for(const member of members.sort((a,b)=>a.local-b.local)){
      check(cursor===member.local);
      cursor=member.next;
      const {start,packed,method,size,crc}=member;
      await checkBytes(bytes.subarray(start,start+packed),method,size,crc);
    }
    check(cursor===directory);
    return members.length;
  }catch{throw Error('CATALOG_ARCHIVE');}
}
