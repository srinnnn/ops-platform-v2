// Local-only synthetic OIDC issuer around the unchanged, pinned ops-core handler.
// Copied into an archived Core module by start-core-fixture.ps1; never deployed.
package main

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"html/template"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	core "github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

type receiptFaultKey struct{}
type receiptFaultPool struct{ *sql.DB }
type receiptFaultTx struct{ *sql.Tx }

func (p receiptFaultPool) BeginTx(ctx context.Context, options *sql.TxOptions) (gorm.ConnPool, error) {
	tx, err := p.DB.BeginTx(ctx, options)
	if err != nil {
		return nil, err
	}
	fault := ctx.Value(receiptFaultKey{})
	counter, selected := fault.(*atomic.Int32)
	if fault == true || (selected && counter.Add(1) == 2) {
		return &receiptFaultTx{tx}, nil
	}
	return tx, nil
}

func (t *receiptFaultTx) Commit() error {
	if err := t.Tx.Commit(); err != nil {
		return err
	}
	return errors.New("synthetic commit receipt lost")
}

type authorization struct {
	State, Nonce, Challenge, Redirect, Subject string
	Expires                                    time.Time
}
type issuer struct {
	mu      sync.Mutex
	origin  string
	key     *rsa.PrivateKey
	pending map[string]authorization
	codes   map[string]authorization
	access  map[string]string
}

func randomID() string {
	b := make([]byte, 32)
	if _, e := rand.Read(b); e != nil {
		panic(e)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
func jsonReply(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
func (p *issuer) sign(subject, nonce string) string {
	h, _ := json.Marshal(map[string]any{"alg": "RS256", "kid": "portal-synthetic"})
	b, _ := json.Marshal(map[string]any{"iss": p.origin + "/__synthetic_oidc", "sub": subject, "aud": "portal-synthetic-client", "iat": time.Now().Unix(), "exp": time.Now().Add(5 * time.Minute).Unix(), "nonce": nonce})
	data := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(b)
	sum := sha256.Sum256([]byte(data))
	sig, e := rsa.SignPKCS1v15(rand.Reader, p.key, crypto.SHA256, sum[:])
	if e != nil {
		panic(e)
	}
	return data + "." + base64.RawURLEncoding.EncodeToString(sig)
}
func (p *issuer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	base := p.origin + "/__synthetic_oidc"
	switch r.URL.Path {
	case "/__synthetic_oidc/.well-known/openid-configuration":
		jsonReply(w, map[string]any{"issuer": base, "authorization_endpoint": base + "/authorize", "token_endpoint": base + "/token", "jwks_uri": base + "/jwks", "userinfo_endpoint": base + "/userinfo", "revocation_endpoint": base + "/revoke"})
	case "/__synthetic_oidc/jwks":
		jsonReply(w, map[string]any{"keys": []any{map[string]any{"kty": "RSA", "kid": "portal-synthetic", "use": "sig", "alg": "RS256", "n": base64.RawURLEncoding.EncodeToString(p.key.N.Bytes()), "e": "AQAB"}}})
	case "/__synthetic_oidc/authorize":
		if r.Method == "GET" {
			q := r.URL.Query()
			if q.Get("client_id") != "portal-synthetic-client" || q.Get("redirect_uri") != p.origin+"/api/core/v1/auth/callback" || q.Get("code_challenge_method") != "S256" || len(q.Get("code_challenge")) != 43 || q.Get("state") == "" || q.Get("nonce") == "" {
				http.Error(w, "invalid synthetic authorization", 400)
				return
			}
			id := randomID()
			p.mu.Lock()
			p.pending[id] = authorization{State: q.Get("state"), Nonce: q.Get("nonce"), Challenge: q.Get("code_challenge"), Redirect: q.Get("redirect_uri"), Expires: time.Now().Add(3 * time.Minute)}
			p.mu.Unlock()
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_ = template.Must(template.New("login").Parse(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>合成 OIDC 测试身份</title><h1>仅本地合成身份</h1><p>这不是公司 UAC。不会索取密码或生产凭据。</p><form method="post"><input type="hidden" name="attempt" value="{{.}}"><label>测试身份 <select name="subject"><option value="admin">合成管理员</option><option value="backup-admin">备用合成管理员</option><option value="employee">合成员工（仅品牌 A）</option><option value="unprovisioned">未预建员工</option></select></label><button type="submit">使用合成身份继续</button></form></html>`)).Execute(w, id)
			return
		}
		if r.Method != "POST" || r.Header.Get("Origin") != p.origin {
			http.Error(w, "synthetic origin required", 403)
			return
		}
		_ = r.ParseForm()
		p.mu.Lock()
		a, ok := p.pending[r.Form.Get("attempt")]
		delete(p.pending, r.Form.Get("attempt"))
		code := randomID()
		a.Subject = r.Form.Get("subject")
		if ok && a.Expires.After(time.Now()) && (a.Subject == "admin" || a.Subject == "backup-admin" || a.Subject == "employee" || a.Subject == "unprovisioned") {
			p.codes[code] = a
		} else {
			ok = false
		}
		p.mu.Unlock()
		if !ok {
			http.Error(w, "expired synthetic attempt", 400)
			return
		}
		http.Redirect(w, r, a.Redirect+"?"+url.Values{"code": {code}, "state": {a.State}}.Encode(), http.StatusSeeOther)
	case "/__synthetic_oidc/token":
		id, secret, ok := r.BasicAuth()
		if r.Method != "POST" || !ok || id != "portal-synthetic-client" || secret != "synthetic-only" {
			http.Error(w, "invalid client", 401)
			return
		}
		_ = r.ParseForm()
		p.mu.Lock()
		a, ok := p.codes[r.Form.Get("code")]
		delete(p.codes, r.Form.Get("code"))
		p.mu.Unlock()
		sum := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
		if !ok || !a.Expires.After(time.Now()) || r.Form.Get("grant_type") != "authorization_code" || r.Form.Get("redirect_uri") != a.Redirect || base64.RawURLEncoding.EncodeToString(sum[:]) != a.Challenge {
			http.Error(w, "code or PKCE rejected", 400)
			return
		}
		token := randomID()
		p.mu.Lock()
		p.access[token] = a.Subject
		p.mu.Unlock()
		jsonReply(w, map[string]any{"access_token": token, "token_type": "Bearer", "expires_in": 300, "id_token": p.sign(a.Subject, a.Nonce)})
	case "/__synthetic_oidc/userinfo":
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		p.mu.Lock()
		subject, ok := p.access[token]
		p.mu.Unlock()
		if !ok {
			http.Error(w, "invalid access", 401)
			return
		}
		jsonReply(w, map[string]any{"sub": subject})
	case "/__synthetic_oidc/revoke":
		id, secret, ok := r.BasicAuth()
		if r.Method != "POST" || !ok || id != "portal-synthetic-client" || secret != "synthetic-only" {
			http.Error(w, "invalid client", 401)
			return
		}
		_ = r.ParseForm()
		p.mu.Lock()
		delete(p.access, r.Form.Get("token"))
		p.mu.Unlock()
		w.WriteHeader(200)
	default:
		http.NotFound(w, r)
	}
}

func certificate(dir string) ([]byte, []byte, error) {
	cpPath, kpPath := filepath.Join(dir, "localhost-cert.pem"), filepath.Join(dir, "localhost-key.pem")
	if cp, e := os.ReadFile(cpPath); e == nil {
		kp, e := os.ReadFile(kpPath)
		if e != nil {
			return nil, nil, e
		}
		pair, e := tls.X509KeyPair(cp, kp)
		if e != nil {
			return nil, nil, e
		}
		cert, e := x509.ParseCertificate(pair.Certificate[0])
		if e != nil {
			return nil, nil, e
		}
		if e = cert.VerifyHostname("localhost"); e != nil {
			return nil, nil, e
		}
		if !cert.NotAfter.After(time.Now()) {
			return nil, nil, fmt.Errorf("local certificate expired; create new isolated fixture runtime")
		}
		return cp, kp, nil
	}
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		return nil, nil, e
	}
	serial, e := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if e != nil {
		return nil, nil, e
	}
	cert := x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "ops-portal LOCAL SYNTHETIC ONLY"}, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(24 * time.Hour), DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true}
	der, e := x509.CreateCertificate(rand.Reader, &cert, &cert, &key.PublicKey, key)
	if e != nil {
		return nil, nil, e
	}
	cp := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	kp := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	if e = os.MkdirAll(dir, 0700); e != nil {
		return nil, nil, e
	}
	if e = os.WriteFile(filepath.Join(dir, "localhost-cert.pem"), cp, 0600); e != nil {
		return nil, nil, e
	}
	e = os.WriteFile(filepath.Join(dir, "localhost-key.pem"), kp, 0600)
	return cp, kp, e
}
func main() {
	dir := flag.String("runtime", "", "dedicated local runtime directory")
	origin := flag.String("origin", "https://localhost:19443", "local Portal origin")
	certOnly := flag.Bool("cert-only", false, "generate local certificate then exit")
	receipts := flag.Bool("operation-receipts", false, "enable the local operation receipt acceptance scenario")
	flag.Parse()
	if *dir == "" || *origin != "https://localhost:19443" {
		panic("dedicated runtime and fixed loopback origin required")
	}
	cp, _, e := certificate(*dir)
	if e != nil {
		panic(e)
	}
	if *certOnly {
		return
	}
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		panic(e)
	}
	p := &issuer{origin: *origin, key: key, pending: map[string]authorization{}, codes: map[string]authorization{}, access: map[string]string{}}
	config := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:portal-synthetic-" + randomID() + "?mode=memory&cache=shared", StorageRoot: filepath.Join(*dir, "files"), Issuer: *origin + "/__synthetic_oidc", ClientID: "portal-synthetic-client", ClientSecretRef: "fixture-client", PublicOrigin: *origin, RedirectURI: *origin + "/api/core/v1/auth/callback", EnableLocal: true}
	config.OperationReceipts, config.OperationReceiptUploads = *receipts, *receipts
	vault := &core.MemoryVault{}
	_ = vault.Put(config.ClientSecretRef, "synthetic-only")
	if e = config.Validate(); e != nil {
		panic(e)
	}
	db, e := core.OpenDB(config, vault)
	if e != nil {
		panic(e)
	}
	if e = core.Migrate(db); e != nil {
		panic(e)
	}
	must := func(e error) {
		if e != nil {
			panic(e)
		}
	}
	must(db.Create(&[]core.Employee{{ID: "admin", Name: "合成管理员", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "employee", Name: "合成员工", Status: "ACTIVE", Revision: 1}}).Error)
	subjects := []string{"admin", "employee"}
	if *receipts {
		must(db.Create(&core.Employee{ID: "backup-admin", Name: "备用合成管理员", Status: "ACTIVE", Superadmin: true, Revision: 1}).Error)
		subjects = append(subjects, "backup-admin")
	}
	for _, id := range subjects {
		must(db.Create(&core.IdentityMapping{ID: "mapping-" + id, SubjectKey: core.IdentityKey(config.Issuer, id), EmployeeID: id, Revision: 1}).Error)
	}
	must(db.Create(&[]core.Brand{{ID: "synthetic-a", Name: "合成品牌 A", Status: "ACTIVE", Epoch: 1, Revision: 1}, {ID: "synthetic-b", Name: "合成品牌 B", Status: "ACTIVE", Epoch: 2, Revision: 2}}).Error)
	for i, app := range []core.Application{{ID: "daily", ModuleID: "P1", Name: "日报", Actions: []string{"view", "execute", "file.upload", "file.download", "file.metadata.read"}, Active: true, Revision: 1}, {ID: "assets", ModuleID: "P2", Name: "素材查询", Actions: []string{"view"}, Active: true, Revision: 1}} {
		must(db.Create(&app).Error)
		for _, brand := range []string{"synthetic-a", "synthetic-b"} {
			if brand == "synthetic-a" && app.ID == "assets" {
				continue // Brand A has no opening row for this catalog application.
			}
			must(db.Create(&core.BrandApplication{BrandID: brand, ApplicationID: app.ID, Active: true, Revision: 1}).Error)
		}
		if i == 0 {
			must(db.Create(&core.Grant{ID: "grant-employee-a", EmployeeID: "employee", BrandID: "synthetic-a", Epoch: 1, ModuleID: "P1", ApplicationID: app.ID, Actions: []string{"view"}, Status: "ACTIVE", Reason: "synthetic seed", GrantedBy: "admin", Revision: 1}).Error)
		}
	}
	must(db.Create(&core.BrandMembership{EmployeeID: "employee", BrandID: "synthetic-a", Epoch: 1, Active: true, Revision: 1}).Error)
	// An older grant is visible to administrators but no longer grants brand B access.
	must(db.Create(&core.BrandMembership{EmployeeID: "employee", BrandID: "synthetic-b", Epoch: 1, Active: true, Revision: 1}).Error)
	must(db.Create(&core.ModuleMembership{EmployeeID: "employee", BrandID: "synthetic-a", ModuleID: "P1", Epoch: 1, Active: true, Revision: 1}).Error)
	app, e := core.NewApp(config, db, vault, nil)
	must(e)
	must(os.MkdirAll(app.Config.StorageRoot, 0700))
	must(core.ProbeLocalUploadStorage(app.Config))
	raw, e := db.DB()
	must(e)
	defer raw.Close()
	// Use the real Core transaction error classifier after a committed SQLite write.
	// The fault applies only to this fixture's explicit employee-create probe.
	app.DB = db.Session(&gorm.Session{NewDB: true, Initialized: true})
	app.DB.Statement.ConnPool = receiptFaultPool{raw}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(cp)
	app.HTTPClient = &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil, TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	mux := http.NewServeMux()
	mux.Handle("/__synthetic_oidc/", p)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/core/v1/employees" {
			if *receipts && r.Header.Get("X-Fixture-Fault") == "lose-business-commit" {
				r = r.WithContext(context.WithValue(r.Context(), receiptFaultKey{}, &atomic.Int32{}))
			} else if !*receipts && strings.HasPrefix(r.Header.Get("Idempotency-Key"), "fixture-lost-receipt-") {
				r = r.WithContext(context.WithValue(r.Context(), receiptFaultKey{}, true))
			}
		}
		app.ServeHTTP(w, r)
	})
	srv := &http.Server{Addr: "127.0.0.1:19444", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	done := make(chan os.Signal, 1)
	signal.Notify(done, os.Interrupt)
	go func() {
		<-done
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()
	fmt.Println("SYNTHETIC_ONLY real Core + OIDC fixture ready on http://127.0.0.1:19444; Portal HTTPS origin " + *origin)
	if e = srv.ListenAndServe(); e != nil && e != http.ErrServerClosed {
		panic(e)
	}
}
