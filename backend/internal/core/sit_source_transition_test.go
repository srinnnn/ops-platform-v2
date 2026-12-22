package core

import (
	"strings"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func sitSourceFixture(t *testing.T) (*gorm.DB, HAContract, HAContract, sitSourceGrant) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{Logger: logger.Discard})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	t.Cleanup(func() { pool.Close() })
	if err := db.AutoMigrate(&HAContract{}, &AuditEvent{}); err != nil {
		t.Fatal(err)
	}
	a := HAContract{ID: "core", ClusterID: sitWorkspaceCluster, DatabaseFingerprint: sitWorkspaceDBFingerprint,
		SchemaVersion: CurrentSchemaVersion, SigningFingerprint: textHash("sign"), EncryptionFingerprint: textHash("enc"),
		SourceVersion: strings.Repeat("a", 40), ConfigDigest: textHash("config-a")}
	if err := db.Create(&a).Error; err != nil {
		t.Fatal(err)
	}
	b := a
	b.SourceVersion, b.ConfigDigest = strings.Repeat("b", 40), textHash("config-b")
	g := sitSourceGrant{ReleaseID: "release-1", PriorImage: "sha256:" + textHash("image-a"),
		NextImage: "sha256:" + textHash("image-b"), ExpiresAt: now().Add(10 * time.Minute)}
	return db, a, b, g
}

func expectSITSource(t *testing.T, db *gorm.DB, prior, next HAContract, g sitSourceGrant, op, want string, row HAContract, events int64) {
	t.Helper()
	g.Operation = op
	var got string
	err := coreTransaction(db, func(tx *gorm.DB) error {
		var e error
		got, e = sitSourceTransition(tx, prior, next, g)
		return e
	})
	if (err == nil) != (want != "") || got != want {
		t.Fatalf("%s %s: got %q, %v; want %q", g.ReleaseID, op, got, err, want)
	}
	var live HAContract
	var count int64
	if db.Take(&live, "id = ?", "core").Error != nil || live != row ||
		db.Model(&AuditEvent{}).Count(&count).Error != nil || count != events {
		t.Fatalf("%s %s: unexpected HA contract or audit count %d, want %d", g.ReleaseID, op, count, events)
	}
}

func TestSITSourceTransitionReleasesAndRestoration(t *testing.T) {
	db, a, b, first := sitSourceFixture(t)
	const changed = "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY"
	expectSITSource(t, db, a, b, first, "check", "SIT_SOURCE_PREVIOUS", a, 0)
	expectSITSource(t, db, a, b, first, "restore", "", a, 0)
	expectSITSource(t, db, a, b, first, "apply", changed, b, 1)
	expectSITSource(t, db, a, b, first, "check", "SIT_SOURCE_CURRENT", b, 1)
	expectSITSource(t, db, a, b, first, "apply", "SIT_SOURCE_CURRENT", b, 1)
	head, err := sitSourceHead(db)
	if err != nil || head.EventID != sitSourceEventID(first.ReleaseID, "apply") || head.Action != sitSourceApply ||
		head.Details["prior_source_version"] != a.SourceVersion || head.Details["source_version"] != b.SourceVersion ||
		head.Details["image"] != first.NextImage || head.Details["prior_image"] != first.PriorImage {
		t.Fatal("missing deployment evidence", err)
	}
	c := b
	c.SourceVersion, c.ConfigDigest = strings.Repeat("c", 40), textHash("config-c")
	second := sitSourceGrant{ReleaseID: "release-2", PriorImage: first.NextImage, NextImage: "sha256:" + textHash("image-c"),
		PreviousEventID: head.EventID, ExpiresAt: first.ExpiresAt}
	wrongImage := second
	wrongImage.PriorImage = "sha256:" + textHash("unrelated image")
	expectSITSource(t, db, b, c, wrongImage, "apply", "", b, 1)
	expectSITSource(t, db, b, c, second, "apply", changed, c, 2)
	expectSITSource(t, db, a, b, first, "restore", "", c, 2)
	expectSITSource(t, db, b, c, second, "restore", changed, b, 3)
	expectSITSource(t, db, b, c, second, "restore", "SIT_SOURCE_RESTORED", b, 3)
	expectSITSource(t, db, b, c, second, "check", "SIT_SOURCE_RESTORED", b, 3)
	restored, err := sitSourceHead(db)
	if err != nil || restored.Action != sitSourceRestore || restored.Details["parent_event_id"] != sitSourceEventID(second.ReleaseID, "apply") ||
		restored.Details["prior_source_version"] != c.SourceVersion || restored.Details["source_version"] != b.SourceVersion ||
		restored.Details["image"] != second.PriorImage || restored.Details["prior_image"] != second.NextImage {
		t.Fatal("missing restoration evidence", err)
	}
	// B is active again, but neither the old rollback nor the old apply may run.
	expectSITSource(t, db, a, b, first, "restore", "", b, 3)
	expectSITSource(t, db, b, c, second, "apply", "", b, 3)
	third := second
	third.ReleaseID = "release-3"
	expectSITSource(t, db, b, c, third, "apply", "", b, 3)
	third.PreviousEventID = restored.EventID
	expectSITSource(t, db, b, c, third, "apply", changed, c, 4)
	expectSITSource(t, db, b, c, second, "restore", "", c, 4)
	expectSITSource(t, db, b, c, third, "restore", changed, b, 5)
	second.PreviousEventID = sitSourceEventID(third.ReleaseID, "restore")
	expectSITSource(t, db, b, c, second, "apply", "", b, 5)
}

func TestSITSourceTransitionRequiresExactContractAndGrant(t *testing.T) {
	db, a, b, grant := sitSourceFixture(t)
	grant.Operation = "apply"
	if _, err := sitSourceTransition(db, a, b, grant); err == nil {
		t.Fatal("accepted a non-transactional write")
	}
	expectSITSource(t, db, a, b, grant, "invalid", "", a, 0)
	for _, change := range []func(*HAContract){
		func(h *HAContract) { h.ClusterID = "another" },
		func(h *HAContract) { h.DatabaseFingerprint = textHash("other") },
		func(h *HAContract) { h.SchemaVersion = "new" },
		func(h *HAContract) { h.EncryptionFingerprint = textHash("rotation") },
		func(h *HAContract) { h.SigningFingerprint = textHash("rotation") },
		func(h *HAContract) { h.SourceVersion = a.SourceVersion },
		func(h *HAContract) { h.ConfigDigest = a.ConfigDigest },
	} {
		bad := b
		change(&bad)
		expectSITSource(t, db, a, bad, grant, "apply", "", a, 0)
	}
	wrong := a
	wrong.ConfigDigest = textHash("other")
	expectSITSource(t, db, wrong, b, grant, "apply", "", a, 0)
	wrong = a
	wrong.SourceVersion = strings.Repeat("d", 40)
	expectSITSource(t, db, wrong, b, grant, "apply", "", a, 0)
	for _, change := range []func(*sitSourceGrant){
		func(g *sitSourceGrant) { g.ReleaseID = "" },
		func(g *sitSourceGrant) { g.PreviousEventID = textHash("unknown event") },
		func(g *sitSourceGrant) { g.ExpiresAt = now() },
		func(g *sitSourceGrant) { g.NextImage = "latest" },
		func(g *sitSourceGrant) { g.NextImage = g.PriorImage },
	} {
		bad := grant
		change(&bad)
		expectSITSource(t, db, a, b, bad, "apply", "", a, 0)
	}
	expectSITSource(t, db, a, b, grant, "apply", "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY", b, 1)
	for _, change := range []func(*sitSourceGrant){
		func(g *sitSourceGrant) { g.PriorImage = "sha256:" + textHash("other") },
		func(g *sitSourceGrant) { g.NextImage = "sha256:" + textHash("other") },
		func(g *sitSourceGrant) { g.PreviousEventID = textHash("replacement") },
		func(g *sitSourceGrant) { g.ExpiresAt = g.ExpiresAt.Add(time.Hour) },
		func(g *sitSourceGrant) { g.ExpiresAt = now() },
	} {
		bad := grant
		change(&bad)
		expectSITSource(t, db, a, b, bad, "apply", "", b, 1)
		expectSITSource(t, db, a, b, bad, "restore", "", b, 1)
	}
	expectSITSource(t, db, wrong, b, grant, "restore", "", b, 1)
	if err := db.Model(&AuditEvent{}).Where("action = ?", sitSourceApply).Update("content_hash", textHash("tamper")).Error; err != nil {
		t.Fatal(err)
	}
	expectSITSource(t, db, a, b, grant, "restore", "", b, 1)
}

func TestSITSourceTransitionAtomicAuditAndReadback(t *testing.T) {
	db, a, b, grant := sitSourceFixture(t)
	for _, trigger := range []string{
		"BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'test'); END",
		"AFTER INSERT ON audit_events BEGIN UPDATE ha_contracts SET config_digest='changed'; END",
		"BEFORE UPDATE ON ha_contracts BEGIN SELECT RAISE(IGNORE); END",
	} {
		if err := db.Exec("CREATE TRIGGER reject_change " + trigger).Error; err != nil {
			t.Fatal(err)
		}
		expectSITSource(t, db, a, b, grant, "apply", "", a, 0)
		if err := db.Exec("DROP TRIGGER reject_change").Error; err != nil {
			t.Fatal(err)
		}
	}
	expectSITSource(t, db, a, b, grant, "apply", "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY", b, 1)
	if err := db.Exec("CREATE TRIGGER reject_restore BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'test'); END").Error; err != nil {
		t.Fatal(err)
	}
	expectSITSource(t, db, a, b, grant, "restore", "", b, 1)
}
