import {test} from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {clearanceJournal,readClearanceJournal} from './extension/clearance-journal.mjs';
globalThis.crypto ??= webcrypto;

const scope={employee_id:'employee',device_id:'device',device_generation:1,execution_id:'execution',kind:'run'};
function storage() {
  const data=new Map();
  return {data,async add(key,value){const index=JSON.stringify(key);if(data.has(index))throw Error('duplicate');data.set(index,structuredClone(value));},
    async list(prefix){return [...data].map(([key,value])=>[JSON.parse(key),value])
      .filter(([key])=>prefix.every((part,i)=>key[i]===part)).sort((a,b)=>a[0].at(-1)-b[0].at(-1)).map(([,value])=>value);}};
}
test('journal persists encrypted, ordered intents across worker instances without replay',async()=>{
  const disk=storage(), first=clearanceJournal(scope,disk);
  await first.start({state:'RUNNING',plan:{codes:['KIC_1-1-1-1']}});
  await Promise.all([first.write({state:'INTENT',operation:'create'}),first.write({state:'INTENT',operation:'bind'})]);
  const rows=await readClearanceJournal(scope,disk);
  assert.deepEqual(rows.map(row=>row.state),['RUNNING','INTENT','INTENT']);
  assert.deepEqual(rows.slice(1).map(row=>row.operation),['create','bind']);
  for (const value of disk.data.values()) {
    assert.equal(value.key.extractable,false);
    assert.equal(JSON.stringify(value).includes('KIC_1-1-1-1'),false);
  }
  const restarted=clearanceJournal(scope,disk);
  await assert.rejects(restarted.start({state:'RUNNING'}),/duplicate/);
  await assert.rejects(restarted.write({state:'INTENT'}),/CLEARANCE_JOURNAL_INVALID/);
  assert.equal((await readClearanceJournal(scope,disk)).length,3);
});
test('concurrent starts admit only one writer and isolate employees, devices and executions',async()=>{
  const disk=storage(), one=clearanceJournal(scope,disk),two=clearanceJournal(scope,disk);
  const result=await Promise.allSettled([one.start({state:'A'}),two.start({state:'B'})]);
  assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
  for(const patch of [{employee_id:'other'},{device_id:'other'},{execution_id:'other'},{device_generation:2},{kind:'session'}])
    assert.deepEqual(await readClearanceJournal({...scope,...patch},disk),[]);
});
test('failed persistence stops later writes and swapped encrypted records fail validation',async()=>{
  const disk=storage(), first=clearanceJournal(scope,disk);
  await first.start({state:'RUNNING'});
  const add=disk.add;disk.add=async()=>{throw Error('disk unavailable');};
  await assert.rejects(first.write({state:'INTENT'}));disk.add=add;
  await assert.rejects(first.write({state:'INTENT'}),/CLEARANCE_JOURNAL_INVALID/);
  const other={...scope,execution_id:'other'},second=clearanceJournal(other,disk);
  await second.start({state:'RUNNING'});
  const keys=[...disk.data.keys()];disk.data.set(keys[0],disk.data.get(keys[1]));
  await assert.rejects(readClearanceJournal(scope,disk),/CLEARANCE_JOURNAL_INVALID/);
});
