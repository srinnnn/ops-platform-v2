package core

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Actual Portal helpers + actual Core HTTP/SQLite, with synthetic identity and
// browser-storage adapters only. This is not a browser, UAC or SIT acceptance.
func TestWorkflowTemplatePortalRealHTTP(t *testing.T) {
	root := os.Getenv("OPS_TEMPLATE_PORTAL_SOURCE")
	if root == "" {
		t.Skip("explicit actual Portal source and existing Node/esbuild required")
	}
	if !filepath.IsAbs(root) {
		t.Fatal("absolute Portal source directory required")
	}
	module := filepath.Join(root, "src", "api", "workflowTemplateSubmission.ts")
	esbuild := filepath.Join(root, "node_modules", ".pnpm", "esbuild@0.25.12", "node_modules", "esbuild", "lib", "main.js")
	for _, file := range []string{module, esbuild} {
		if info, err := os.Stat(file); err != nil || info.IsDir() {
			t.Fatalf("existing dependency/source unavailable: %s", file)
		}
	}
	node := os.Getenv("OPS_TEMPLATE_PORTAL_NODE")
	if node == "" {
		var err error
		node, err = exec.LookPath("node")
		if err != nil {
			t.Fatal("existing Node executable unavailable; do not install")
		}
	}
	if !filepath.IsAbs(node) {
		t.Fatal("absolute existing Node executable required")
	}
	before, err := os.ReadFile(module)
	if err != nil {
		t.Fatal(err)
	}
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(a.DB); err != nil {
		t.Fatal(err)
	}
	seedPortalTemplates(t, a)
	type httpCall struct {
		Method string `json:"method"`
		Path   string `json:"path"`
		Actor  string `json:"actor"`
	}
	var mu sync.Mutex
	var calls []httpCall
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.RemoteAddr == "" || !strings.HasPrefix(r.URL.Path, "/api/core/v1/me/workflow-template") {
			http.Error(w, "test route denied", 403)
			return
		}
		mu.Lock()
		calls = append(calls, httpCall{r.Method, r.URL.Path, r.Header.Get("X-Synthetic-Identity")})
		mu.Unlock()
		a.ServeHTTP(w, r)
	}))
	defer server.Close()
	a.Config.PublicOrigin = server.URL
	folder := t.TempDir()
	entry := filepath.Join(folder, "portal.ts")
	bundle := filepath.Join(folder, "portal.mjs")
	moduleJSON, _ := json.Marshal(filepath.ToSlash(module))
	coreJSON, _ := json.Marshal(filepath.ToSlash(filepath.Join(root, "src", "api", "core.ts")))
	script := strings.ReplaceAll(templatePortalHTTPFixture, "__SUBMISSION__", string(moduleJSON))
	script = strings.ReplaceAll(script, "__CORE__", string(coreJSON))
	if err := os.WriteFile(entry, []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	buildJS := `const esbuild=require(process.argv[1]);if(esbuild.version!=='0.25.12')throw Error('unexpected existing esbuild');esbuild.buildSync({entryPoints:[process.argv[2]],bundle:true,platform:'node',format:'esm',target:'node22',outfile:process.argv[3],logLevel:'warning'});`
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "-e", buildJS, esbuild, entry, bundle)
	// Do not inherit tokens, proxy/TLS overrides or Node preload hooks into
	// this synthetic fixture. Existing dependencies are resolved from disk.
	var nodeEnv []string
	for _, name := range []string{"SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP"} {
		if value, ok := os.LookupEnv(name); ok {
			nodeEnv = append(nodeEnv, name+"="+value)
		}
	}
	cmd.Env = nodeEnv
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("existing esbuild bundle failed: %v %s", err, output)
	}
	cmd = exec.CommandContext(ctx, node, bundle, server.URL)
	cmd.Env = nodeEnv
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("actual Portal helpers against real Core failed: %v %s", err, output)
	}
	var result map[string]any
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("fixture result is not JSON: %v %s", err, output)
	}
	if result["status"] != "VERIFIED_LOCAL_SYNTHETIC_HTTP" {
		t.Fatal(result)
	}
	after, err := os.ReadFile(module)
	if err != nil || sha256.Sum256(before) != sha256.Sum256(after) {
		t.Fatal("actual Portal helper changed during test", err)
	}
	var templates, creates, archives, executions int64
	for _, query := range []struct {
		model any
		where string
		value any
		count *int64
	}{
		{&workflowTemplate{}, "", nil, &templates}, {&AuditEvent{}, "action = ?", "workflow-template.create", &creates},
		{&AuditEvent{}, "action = ?", "workflow-template.archive", &archives}, {&Execution{}, "", nil, &executions},
	} {
		db := a.DB.Model(query.model)
		if query.where != "" {
			db = db.Where(query.where, query.value)
		}
		if err := db.Count(query.count).Error; err != nil {
			t.Fatal(err)
		}
	}
	if templates != 3 || creates != 3 || archives != 1 || executions != 0 {
		t.Fatalf("unexpected persisted writes: templates=%d creates=%d archives=%d executions=%d", templates, creates, archives, executions)
	}
	mu.Lock()
	result["core_http_calls"] = append([]httpCall(nil), calls...)
	mu.Unlock()
	result["portal_helper_sha256"] = fmt.Sprintf("%x", sha256.Sum256(before))
	result["portal_helper_source"] = module
	result["persisted"] = map[string]int64{"templates": templates, "create_audits": creates, "archive_audits": archives, "executions": executions}
	result["real_uac"] = false
	result["real_browser"] = false
	result["sit_accessed"] = false
	if destination := os.Getenv("OPS_TEMPLATE_PORTAL_EVIDENCE"); destination != "" {
		if !filepath.IsAbs(destination) {
			t.Fatal("absolute evidence path required")
		}
		data, err := json.MarshalIndent(result, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		file, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = file.Write(append(data, '\n')); err != nil {
			file.Close()
			t.Fatal(err)
		}
		if err = file.Close(); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("Actual Portal TS helpers over real loopback Core: 3 templates/3 create audits/1 archive/0 executions; only GET on lost-response recovery; source SHA256=%x", sha256.Sum256(before))
}

func seedPortalTemplates(t *testing.T, a *App) {
	t.Helper()
	const app = "template-app"
	actions := []string{"view", "execute"}
	rows := []any{
		&Employee{ID: "other", Name: "另一位员工", Status: "ACTIVE", Revision: 1},
		&Application{ID: app, ModuleID: "P1", Active: true, Actions: actions},
	}
	for _, brand := range []string{"template-store-one", "template-store-two"} {
		rows = append(rows, &Brand{ID: brand, Status: "ACTIVE", Epoch: 1},
			&BrandApplication{BrandID: brand, ApplicationID: app, Active: true})
		// Both employees can use the application. Only ownership may hide a private template.
		for _, actor := range []string{"user", "other"} {
			rows = append(rows,
				&BrandMembership{EmployeeID: actor, BrandID: brand, Epoch: 1, Active: true, Confirmed: true},
				&ModuleMembership{EmployeeID: actor, BrandID: brand, ModuleID: "P1", Epoch: 1, Active: true, Confirmed: true},
				&Grant{ID: actor + "-" + brand, EmployeeID: actor, BrandID: brand, ModuleID: "P1", ApplicationID: app,
					Epoch: 1, Status: "ACTIVE", StartsAt: syntheticGrantStart(), Actions: actions})
		}
	}
	for _, row := range rows {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	a.Identity.(*SyntheticIdentity).Principals["other"] = Principal{Kind: "employee", Subject: "other", EmployeeID: "other"}
}

const templatePortalHTTPFixture = `
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {submitWorkflowTemplate,pendingWorkflowTemplate,archiveWorkflowTemplate,pendingTemplateArchive} from __SUBMISSION__;
import {coreRequest,ApiError} from __CORE__;
const origin=process.argv[2],target=new URL(origin);
assert.equal(target.protocol,'http:');assert.equal(target.hostname,'127.0.0.1');assert.ok(target.port);
const values=new Map();
Object.defineProperty(globalThis,'localStorage',{value:{getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,String(v)),removeItem:k=>values.delete(k),clear:()=>values.clear(),key:i=>[...values.keys()][i]??null,get length(){return values.size;}}});
const held=new Set();
Object.defineProperty(globalThis,'navigator',{value:{locks:{request:async(name,options,run)=>{if(held.has(name))return run(null);held.add(name);try{return await run({name});}finally{held.delete(name);}}}}});
Object.defineProperty(globalThis,'crypto',{value:webcrypto});
Object.defineProperty(globalThis,'window',{value:{location:{origin},dispatchEvent:()=>true}});
Object.defineProperty(globalThis,'document',{value:{cookie:''}});
let actor='user',dropNext='',dropped=0;const calls=[];const actualFetch=globalThis.fetch;
globalThis.fetch=async(input,options={})=>{
  const url=new URL(typeof input==='string'?input:input.url,origin);
  if(url.origin!==origin||!url.pathname.startsWith('/api/core/v1/me/workflow-template'))throw Error('non-owned/non-loopback network rejected');
  const method=(options.method??'GET').toUpperCase();assert.ok(['GET','POST'].includes(method));
  const headers=new Headers(options.headers);headers.set('X-Synthetic-Identity',actor);
  calls.push({method,path:url.pathname,actor,key:headers.get('Idempotency-Key')});
  const response=await actualFetch(url,{...options,headers,redirect:'error'});
  if(method==='POST'&&((dropNext==='create'&&url.pathname==='/api/core/v1/me/workflow-templates')||(dropNext==='archive'&&url.pathname.endsWith('/archives')))){
    assert.equal(response.status,200);await response.text();dropNext='';dropped++;throw Error('synthetic response lost only after real Core response committed');
  }
  return response;
};
const signal=()=>new AbortController().signal;
function plain(name,brand='template-store-one'){
  return {brand_id:brand,application_id:'template-app',name,description:'合成跨端验收',scope:'personal'};
}
function verifyPlain(template,expected){
  for(const [key,value] of Object.entries(expected))assert.equal(template[key],value);
  assert.equal(Object.hasOwn(template,'preset'),false);
  assert.equal(template.archived,false);
  assert.equal(template.can_use,true);
  assert.equal(pendingWorkflowTemplate('user'),null);
}
for(const preset of [null,{kind:'custom',schema_version:1}]){
  await assert.rejects(submitWorkflowTemplate('user',{...plain('拒绝专属参数'),preset},signal()),/无法核实原模板保存记录/);
  assert.equal(calls.length,0);
  assert.equal(values.size,0);
}
const original=plain('普通模板一'),first=await submitWorkflowTemplate('user',original,signal());
verifyPlain(first,original);
const secondBody=plain('普通模板二'),second=await submitWorkflowTemplate('user',secondBody,signal());
verifyPlain(second,secondBody);
assert.notEqual(first.template_id,second.template_id);
const lostBody=plain('另一店铺模板','template-store-two');dropNext='create';
await assert.rejects(submitWorkflowTemplate('user',lostBody,signal()),error=>error instanceof ApiError&&error.outcome==='UNKNOWN');
const pending=structuredClone(pendingWorkflowTemplate('user'));assert.equal(pending.attempted,true);const beforeInvalid=calls.length;
await assert.rejects(submitWorkflowTemplate('user',{...lostBody,name:'不得换键重建'},signal()));assert.equal(calls.length,beforeInvalid);
const beforeResume=calls.length,recovered=await submitWorkflowTemplate('user',lostBody,signal());
assert.deepEqual(calls.slice(beforeResume).map(x=>[x.method,x.path]),[['GET','/api/core/v1/me/workflow-template-submissions/'+pending.key]]);
verifyPlain(recovered,lostBody);
assert.ok(![first.template_id,second.template_id].includes(recovered.template_id));
dropNext='archive';await assert.rejects(archiveWorkflowTemplate('user',first,signal()),error=>error instanceof ApiError&&error.outcome==='UNKNOWN');
const archivePending=structuredClone(pendingTemplateArchive('user'));assert.equal(archivePending.template_id,first.template_id);
const beforeArchiveResume=calls.length;await archiveWorkflowTemplate('user',undefined,signal());
assert.deepEqual(calls.slice(beforeArchiveResume).map(x=>[x.method,x.path]),[['GET','/api/core/v1/me/workflow-templates/'+first.template_id]]);
assert.equal(pendingTemplateArchive('user'),null);
const archived=await coreRequest('/me/workflow-templates/'+first.template_id);assert.equal(archived.archived,true);assert.equal(archived.revision,2);assert.equal(archived.can_use,false);assert.equal(archived.preset,undefined);assert.equal(archived.name,original.name);
actor='other';await assert.rejects(coreRequest('/me/workflow-templates/'+second.template_id),error=>error instanceof ApiError&&error.status===404);
const hidden=await coreRequest('/me/workflow-template-submissions/'+pending.key);assert.deepEqual(hidden,{status:'NOT_FOUND',template:null});
const foreignList=await coreRequest('/me/workflow-templates');assert.deepEqual(foreignList.items,[]);
assert.equal(dropped,2);assert.equal(calls.filter(x=>x.method==='POST'&&x.path==='/api/core/v1/me/workflow-templates').length,3);assert.equal(calls.filter(x=>x.method==='POST'&&x.path.endsWith('/archives')).length,1);
process.stdout.write(JSON.stringify({status:'VERIFIED_LOCAL_SYNTHETIC_HTTP',cases:['actual_create_original_get','null_preset_rejected_before_network','opaque_preset_rejected_before_network','second_store_lost_create_response_only_GET_recovery','changed_unknown_intent_no_request','lost_archive_response_only_GET_recovery','archived_current_readback','other_employee_private_and_key_isolation'],browser_storage:'synthetic memory plus lock adapter',identity:'synthetic Core identity only',transport:'actual product coreRequest/apiFetch over real loopback HTTP',company_accessed:false}));
`
