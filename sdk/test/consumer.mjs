import assert from 'node:assert/strict'
import {createCoreClient,CoreError} from '@ops-platform/core-sdk'
import {compareRelease,createDeviceClient} from '@ops-platform/plugin-sdk'
const [url,brand_id]=process.argv.slice(2)
globalThis.document = {cookie:'__Host-ops-core-csrf=synthetic'}
// Written only by the local Go httptest fixture. No real browser session is used.
assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/)
const transport=globalThis.fetch, calls=[]
let actor='user'
globalThis.fetch=async (path, init) => {
 assert.ok(path.startsWith('/api/core/v1/') && new URL(path,url).origin===url)
 assert.equal(init.redirect,'error')
 assert.equal(init.credentials,'same-origin')
 assert.equal(init.cache,'no-store')
 assert.ok(['GET','POST'].includes(init.method))
 if(init.method==='POST'){
   assert.ok(init.headers.has('Idempotency-Key')&&init.headers.has('X-CSRF-Token'))
   assert.match(path,/^\/api\/core\/v1\/files(?:\/[a-z0-9_-]+\/access-authorizations)?$/)
 }
 const headers=new Headers(init.headers)
 headers.set('X-Synthetic-Identity',actor)
 const reply=await transport(url+path,{...init,headers})
 calls.push([init.method,path.split('?')[0].replaceAll(brand_id,'{scope}'),reply.status])
 return reply
}
const sdk=await createCoreClient()
assert.equal(sdk.employee.employee_id,'user')
assert.equal((await sdk.me()).status,'ACTIVE')
assert.ok((await sdk.brands()).items.some(b=>b.brand_id===brand_id))
assert.ok((await sdk.applications({brand_id})).items.some(a=>a.application_id==='daily'))
assert.ok((await sdk.permissions({brand_id,module_id:'P1',application_id:'daily'})).permissions.some(p=>p.action==='view'))
await assert.rejects(async()=>sdk.employees(),e=>e.status===403)
await assert.rejects(async()=>sdk.permissions({brand_id:'../broken'}),e=>e.code==='INVALID_INPUT')
const tasks=await sdk.tasks({brand_id,include_counts:true})
assert.deepEqual(tasks.items.map(t=>t.execution_id),['job-user'])
assert.equal((await sdk.task('job-user')).execution_id,'job-user')
await assert.rejects(sdk.task('job-admin'),e=>[403,404].includes(e.status))
actor='admin'
await assert.rejects(sdk.me(),e=>e instanceof CoreError && e.code==='ACTOR_CHANGED')
const admin=await createCoreClient()
assert.equal(admin.employee.is_superadmin,true)
assert.equal((await admin.employees()).items.length,2)
assert.equal((await admin.brandMembership('user',brand_id)).active,true)
assert.ok((await admin.moduleMemberships('user',brand_id)).items.some(m=>m.module_id==='P1'))
assert.ok((await admin.openings(brand_id)).items.some(i=>i.application_id==='daily'&&i.enabled))
assert.ok((await admin.grants('user',brand_id)).items.some(g=>g.actions.includes('view')))
assert.ok((await admin.auditEvents({})).items.length>0)
const bytes = 'public fixture'
const meta = await admin.uploadFile({brand_id,module_id:'P1',application_id:'daily',file:new File([bytes],'demo.txt')},{idempotencyKey:crypto.randomUUID()})
const result = await admin.downloadFile({brand_id,file_id:meta.file_id,reason:'SDK test'},{idempotencyKey:crypto.randomUUID()})
assert.equal(await result.text(),bytes)
assert.equal(calls.filter(c=>c[0]==='POST').length,2)
const build={version:'2.1.0',source_sha256:'3'.repeat(64)}
assert.equal(compareRelease(build,build,build.version),'current')
assert.equal(compareRelease(build,{...build,source_sha256:'4'.repeat(64)},build.version),'different')
const sent=[]
const device=createDeviceClient({sendMessage:async m=>{sent.push(m);return {mode:'empty',state:'empty'}}})
assert.equal((await device.view()).mode,'empty')
assert.equal(sent.length,1)
assert.equal(sent[0].action,'view')
console.log(JSON.stringify({synthetic:true,scope:'loopback',calls:calls.length,refused:calls.filter(row=>row[2]===404).length,
  fileRoundTrip:true,client:'installed',plugin:'version-gate, view'}))
