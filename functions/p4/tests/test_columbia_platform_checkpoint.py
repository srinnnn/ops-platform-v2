from pathlib import Path
import subprocess

import pytest


@pytest.mark.parametrize("scenario", ["web", "coupon", "unknown", "isolation"])
def test_original_collector_raw_checkpoint_recovery(scenario):
    module = Path(__file__).resolve().parents[1] / "tools/columbia/platform-checkpoint.js"
    script = r'''
      import assert from 'node:assert/strict';
      const {PlatformCapture}=await import(process.argv[1]);
      const scenario=process.argv[2],stored={'old-history':{important:'preserve'}},details=[];
      let interrupted=true,uploads=0;
      const storage={async get(key){return {[key]:structuredClone(stored[key])};},async set(value){Object.assign(stored,structuredClone(value));}};
      class Original{
        constructor(tab,event,check,confirm){this.event=event;this.check=check;this.confirm=confirm;}
        async invoke(action,args){details.push(args.name);if(args.name==='two'&&interrupted){interrupted=false;throw Error('synthetic interruption');}return {id:args.name,name:args.name};}
        async products(selected){details.push(selected.id);if(selected.id==='two'&&interrupted){interrupted=false;throw Error('synthetic interruption');}return {id:selected.id,complete:true,products:[{raw:'original'}]};}
        async web(){const rows=[];for(const name of ['one','two'])rows.push(await this.invoke('web.detail',{name}));return rows;}
        async coupons(){const rows=[];for(const id of ['one','two'])rows.push(await this.products({id}));return rows;}
      }
      const context={tool:'columbia',task_id:'task',standard_sha256:'a'.repeat(64),operation:scenario==='coupon'?'coupon':'web'};
      const options={storage,CollectorType:Original};
      const first=new PlatformCapture(context,options);
      await assert.rejects(()=>first.collect(1),/interruption/);
      assert.equal((await first.load()).collection_complete,false);
      await assert.rejects(()=>first.upload(()=>{uploads++;}),/完整/);assert.equal(uploads,0);
      const resumed=new PlatformCapture(context,options);const rows=await resumed.collect(2);
      assert.equal(rows.length,2);assert.equal(details.filter(x=>x==='one').length,1);
      assert.equal((await resumed.load()).collection_complete,true);
      const submit=async(ctx,packet)=>{uploads++;assert.equal(packet.collection_complete,true);assert.deepEqual(packet.records,rows);if(scenario==='unknown')throw Error('synthetic unknown');return {task_id:'task',result:{outcome:'FAIL'}};};
      if(scenario==='unknown'){
        await assert.rejects(()=>resumed.upload(submit),/unknown/);
        const restored=new PlatformCapture(context,options);await assert.rejects(()=>restored.upload(submit),/未确认/);assert.equal(uploads,1);
      }else{
        assert.equal((await resumed.upload(submit)).result.outcome,'FAIL');
        const restored=new PlatformCapture(context,options);assert.equal((await restored.upload(submit)).result.outcome,'FAIL');assert.equal(uploads,1);
      }
      if(scenario==='isolation'){
        const other=new PlatformCapture({...context,standard_sha256:'b'.repeat(64)},options);assert.deepEqual((await other.load()).records,[]);
        const otherTask=new PlatformCapture({...context,task_id:'other'},options);assert.deepEqual((await otherTask.load()).records,[]);
      }
      assert.deepEqual(stored['old-history'],{important:'preserve'});
    '''
    result = subprocess.run(["node", "--input-type=module", "-e", script, module.as_uri(), scenario], capture_output=True, timeout=15)
    assert result.returncode == 0, result.stderr.decode("utf-8", errors="replace")
