package core

import (
	"testing"

	"gorm.io/gorm"
)

func TestSITWorkstationSchema(t *testing.T) {
	db := testApp(t).DB
	if err := CheckSITWorkstationSchema(db); err == nil {
		t.Fatal("unmigrated schema reported ready")
	}
	apply := func() error {
		if db.Dialector.Name() == "postgres" {
			_, err := runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) {
				return "", installWorkstationSchemas(tx)
			})
			return err
		}
		return coreTransaction(db, installWorkstationSchemas)
	}
	if err := apply(); err == nil || db.Migrator().HasTable(&reviewSchedule{}) || db.Migrator().HasTable(&FeedbackRecord{}) {
		t.Fatal("expected missing task bindings to prevent all schema changes")
	}
	if err := coreTransaction(db, migrateTaskBindings); err != nil {
		t.Fatal(err)
	}
	// An inconsistent pre-existing feedback table must also roll back schedule creation.
	if err := db.Migrator().CreateTable(&FeedbackRecord{}); err != nil {
		t.Fatal(err)
	}
	if err := apply(); err == nil || db.Migrator().HasTable(&reviewSchedule{}) {
		t.Fatal("expected feedback conflict to roll back the schedule schema")
	}
	if err := db.Migrator().DropTable(&FeedbackRecord{}); err != nil {
		t.Fatal(err)
	}
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	if err := CheckSITWorkstationSchema(db); err != nil {
		t.Fatal(err)
	}
	feedback := employeeFeedback{
		FeedbackRecord: FeedbackRecord{ID: "example", Owner: "user", Category: "problem", Status: "new", Content: "example", CreatedAt: now()},
		ApplicationID:  "example-app",
	}
	if err := db.Create(&feedback).Error; err != nil {
		t.Fatal(err)
	}
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	if err := checkHASchema(db); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	var saved employeeFeedback
	if err := db.Take(&saved, "id = ?", feedback.ID).Error; err != nil || saved.ApplicationID != feedback.ApplicationID {
		t.Fatal("feedback was not preserved", err)
	}
}
