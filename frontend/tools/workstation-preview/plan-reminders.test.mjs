import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPlanReminders} from './plan-reminders.mjs';

test('only the owner receives due and intervention receipts once across restarts', t=>{
  const dir=mkdtempSync(join(tmpdir(),'plan-reminders-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const inbox=owner=>createPlanReminders({owner,storePath:join(dir,'reminders.json')});
  const row={owner:'a',id:'plan',brand:'b',dueAt:'2030-01-01T12:00:00Z',status:'SCHEDULED'};
  const before='2030-01-01T10:00:00Z', due='2030-01-01T11:00:00Z';
  inbox('a').record(row.id,due);
  assert.equal(inbox('a').deliver([row],before).length,0);
  assert.equal(inbox('a').deliver([{...row,status:'CANCELLED'}],due).length,0);
  assert.equal(inbox('b').deliver([row],due).length,0);
  assert.equal(inbox('a').deliver([row],due)[0].channel,'IN_APP');
  assert.equal(inbox('a').deliver([row],due).length,0);
  assert.equal(inbox('a').deliver([{...row,status:'FAILED'}],due)[0].kind,'FAILED');
  assert.equal(inbox('a').list().length,2);
  assert.deepEqual(inbox('b').list(),[]);
  assert.throws(()=>inbox('a').record('plan','local time'));
  inbox('a').record('new',due);inbox('a').record('new',null);
  assert.deepEqual(inbox('a').deliver([{...row,id:'new'}],due),[]);
});
