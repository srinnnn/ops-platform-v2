// Local synthetic integration fixture. Never install as a Core production command.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	c "github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type identity struct {
	mu         sync.RWMutex
	principals map[string]c.Principal
}
type proof struct{ id string }

func (*proof) Synthetic() bool { return true }
func (p *proof) Reconcile(ex *c.Execution, _ c.Principal, ref string) (string, error) {
	if ex.ID != p.id || ref != "outcome-"+p.id {
		return "", &c.APIError{Code: "RECOVERY_EVIDENCE_INVALID", Status: 422, Outcome: "NOT_APPLIED"}
	}
	return "CANCELLED", nil
}
func (p *proof) Verify(ex *c.Execution, refs map[string]any) bool {
	return ex.ID == p.id && refs["stop_evidence_ref"] == "stop-"+p.id && refs["cleanup_evidence_ref"] == "clean-"+p.id
}
func (*identity) Synthetic() bool { return true }
func (i *identity) Authenticate(a *c.App, r *http.Request) (c.Principal, error) {
	if a.Config.Mode != "test" {
		return c.Principal{}, fmt.Errorf("TEST_ONLY")
	}
	i.mu.RLock()
	defer i.mu.RUnlock()
	p, ok := i.principals[r.Header.Get("X-Synthetic-Identity")]
	if !ok {
		return p, &c.APIError{Code: "UNAUTHENTICATED", Status: 401, Outcome: "NOT_APPLIED"}
	}
	return p, nil
}
func main() {
	root := flag.String("root", "", "exclusive scratch directory")
	token := flag.String("token", "", "fixture control token")
	receipts := flag.Bool("operation-receipts", false, "register receipt APIs for explicit synthetic tests")
	flag.Parse()
	if *root == "" || len(*token) < 32 {
		panic("EXCLUSIVE_ROOT_AND_TOKEN_REQUIRED")
	}
	cfg := c.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(*root, "core.sqlite"), StorageRoot: filepath.Join(*root, "files"), EnableLocal: true, LeaseSeconds: 60, HeartbeatSeconds: 90}
	cfg.OperationReceipts = *receipts
	cfg.OperationReceiptUploads = *receipts
	vault := &c.MemoryVault{Values: map[string]string{}}
	db, e := c.OpenDB(cfg, vault)
	if e != nil {
		panic(e)
	}
	if e = c.Migrate(db); e != nil {
		panic(e)
	}
	for _, emp := range []c.Employee{{ID: "admin", Name: "Synthetic Admin", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Name: "Synthetic Operator", Status: "ACTIVE", Revision: 1}} {
		if e = db.Create(&emp).Error; e != nil {
			panic(e)
		}
	}
	id := &identity{principals: map[string]c.Principal{"admin": {Subject: "admin", Kind: "employee", EmployeeID: "admin"}, "user": {Subject: "user", Kind: "employee", EmployeeID: "user"}, "service": {Subject: "p4-service", Kind: "service", EmployeeID: "user", SourceApplication: "ops-p4-review", Scopes: map[string]bool{"automation.enroll": true, "automation.execute": true, "automation.reconcile": true, "audit.event.append": true}}}}
	app, e := c.NewApp(cfg, db, vault, id)
	if e != nil {
		panic(e)
	}
	app.RuntimePolicy = &c.SyntheticRuntimePolicy{Enrollments: map[string]c.Enrollment{"p4-approval": {Subject: "p4-service", EmployeeID: "user", Kind: "EMPLOYEE_AGENT", Version: "1.0.0", Capabilities: []string{"review"}}}}
	// Setup uses legacy writes; a dedicated control action enables receipt gates.
	app.Config.OperationReceipts = false
	app.Config.OperationReceiptUploads = false
	wh := c.NewSyntheticWarehouse()
	app.Warehouse = wh
	mux := http.NewServeMux()
	mux.Handle("/", app)
	mux.HandleFunc("POST /fixture/control", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Fixture-Token") != *token {
			http.Error(w, "denied", 403)
			return
		}
		var b struct{ Op, ID, Brand string }
		if json.NewDecoder(r.Body).Decode(&b) != nil {
			http.Error(w, "invalid", 400)
			return
		}
		out := map[string]any{"ok": true}
		switch b.Op {
		case "fail-auth":
			db.Callback().Query().Before("gorm:query").Register("p4:auth-fault", func(tx *gorm.DB) { tx.AddError(fmt.Errorf("synthetic dependency failure")) })
		case "recover-auth":
			db.Callback().Query().Remove("p4:auth-fault")
		case "receipts":
			if !*receipts {
				http.Error(w, "receipt fixture not enabled", 422)
				return
			}
			app.Config.OperationReceipts = true
			app.Config.OperationReceiptUploads = true
		case "resource":
			id.mu.Lock()
			id.principals[b.ID] = c.Principal{Subject: b.ID, Kind: "resource", ResourceID: b.ID, ResourceGeneration: 1, EmployeeID: "user"}
			id.mu.Unlock()
		case "warehouse":
			out["sha256"] = wh.RegisterData("p4-data", b.Brand, "p4-summary", "synthetic-task", []map[string]any{{"brand": b.Brand, "count": 1}})
		case "expire":
			if e := db.Model(&c.Execution{}).Where("id = ?", b.ID).Update("lease_expires_at", time.Now().UTC().Add(-time.Minute)).Error; e != nil {
				http.Error(w, "failed", 500)
				return
			}
		case "proof":
			app.RecoveryVerifier = &proof{id: b.ID}
			app.ClosureVerifier = &proof{id: b.ID}
		default:
			http.Error(w, "unsupported", 400)
			return
		}
		json.NewEncoder(w).Encode(out)
	})
	ln, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		panic(e)
	}
	json.NewEncoder(os.Stdout).Encode(map[string]string{"url": "http://" + ln.Addr().String(), "scope": "LOCAL_SYNTHETIC_ONLY"})
	if e = http.Serve(ln, mux); e != nil {
		panic(e)
	}
}
