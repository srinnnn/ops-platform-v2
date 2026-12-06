package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const bioreDailyApp = "p1-biore-daily-report"
const bioreRuleMaxBytes = 4 << 20

// The fixed order is shared with Functions' SHA256SUMS-format verifier.
var bioreRuleNames = [...]string{"approved_business_treatments.yaml", "legacy_formula_repairs.yaml", "sku_mapping_adjustments.yaml"}

type bioreRuleEnvelope struct {
	BrandID       string            `json:"brand_id"`
	ApplicationID string            `json:"application_id"`
	TaskID        string            `json:"task_id"`
	Version       string            `json:"version"`
	SHA256        string            `json:"sha256"`
	Files         map[string]string `json:"files"`
}

func bioreRuleDigest(files map[string]string) (string, error) {
	var manifest strings.Builder
	if len(files) != len(bioreRuleNames) {
		return "", errors.New("REPORT_RULE_FILES_INVALID")
	}
	for _, name := range bioreRuleNames {
		value := files[name]
		if strings.TrimSpace(value) == "" || !utf8.ValidString(value) || strings.ContainsRune(value, 0) || len(value) > bioreRuleMaxBytes {
			return "", errors.New("REPORT_RULE_FILES_INVALID")
		}
		fmt.Fprintf(&manifest, "%s  %s\n", textHash(value), name)
	}
	return textHash(manifest.String()), nil
}

func migrateBioreReportRules(db *gorm.DB, authorize func(*gorm.DB) (Principal, error)) error {
	if db.Dialector.Name() != "postgres" {
		return errors.New("REPORT_RULES_POSTGRES_REQUIRED")
	}
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		if ready, err := taskWorkspaceEnrollment(conn); err != nil {
			return err
		} else if !ready {
			return errors.New("TASK_WORKSPACE_MIGRATION_REQUIRED")
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			actor, err := authorize(tx)
			if err != nil {
				return err
			}
			var count int64
			if err := tx.Model(&SchemaMigration{}).Where("version = ?", bioreRulesSchema).Count(&count).Error; err != nil {
				return err
			}
			if count == 1 {
				return validateBioreRuleSchema(tx)
			}
			if tx.Migrator().HasTable(&bioreRuleVersion{}) || tx.Migrator().HasTable(&bioreRulePointer{}) {
				return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
			}
			if err := tx.Migrator().CreateTable(&bioreRuleVersion{}, &bioreRulePointer{}); err != nil {
				return err
			}
			if err := tx.Create(&bioreRulePointer{ID: "active"}).Error; err != nil {
				return err
			}
			if err := validateBioreRuleSchema(tx); err != nil {
				return err
			}
			if err := tx.Create(&SchemaMigration{Version: bioreRulesSchema, AppliedAt: now()}).Error; err != nil {
				return err
			}
			return audit(tx, actor, "biore.report_rules.migrate", bioreToolkitBrand, bioreDailyApp, "SUCCEEDED", map[string]any{"schema_version": bioreRulesSchema})
		})
	})
}

// Publication uses compare-and-swap to prevent stale retries from rolling back
// the active version. A version always refers to the same three file bodies.
func publishBioreReportRules(db *gorm.DB, version, expected string, files map[string]string, reason string, authorize func(*gorm.DB) (Principal, error)) (string, error) {
	if !validID(version) {
		return "", errors.New("REPORT_RULE_VERSION_INVALID")
	}
	sha, err := bioreRuleDigest(files)
	if err != nil {
		return "", err
	}
	raw, err := json.Marshal(files)
	if err != nil {
		return "", err
	}
	err = coreTransaction(db, func(tx *gorm.DB) error {
		actor, err := authorize(tx)
		if err != nil {
			return err
		}
		if err := tx.Take(&SchemaMigration{}, "version = ?", bioreRulesSchema).Error; err != nil {
			return errors.New("REPORT_RULES_MIGRATION_REQUIRED")
		}
		var head bioreRulePointer
		if err := lock(tx).Take(&head, "id = ?", "active").Error; err != nil {
			return err
		}
		if head.Version != expected && head.Version != version {
			return errors.New("REPORT_RULE_VERSION_CONFLICT")
		}
		record := bioreRuleVersion{Version: version, SHA256: sha, Files: workspaceJSON(raw)}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&record).Error; err != nil {
			return err
		}
		var stored bioreRuleVersion
		if err := tx.Take(&stored, "version = ?", version).Error; err != nil {
			return err
		}
		if stored.SHA256 != sha {
			return errors.New("REPORT_RULE_VERSION_CONFLICT")
		}
		if stored.Files != record.Files {
			return errors.New("REPORT_RULES_INTEGRITY_ERROR")
		}
		if head.Version == version && head.SHA256 == sha {
			return nil
		}
		previous := head.Version
		if err := tx.Model(&head).Updates(map[string]any{"version": version, "sha256": sha}).Error; err != nil {
			return err
		}
		return audit(tx, actor, "biore.report_rules.publish", bioreToolkitBrand, bioreDailyApp, "SUCCEEDED", map[string]any{"version": version, "previous_version": previous, "sha256": sha, "reason": reason})
	})
	return sha, err
}

func (s workspaceScope) bioreDaily() bool {
	return s.module == "P1" && s.app == bioreDailyApp && s.brand == bioreToolkitBrand
}

func (c Config) BioreReportRuleScopeEnabled() bool {
	if c.DatabaseDriver != "postgres" || c.SharedWorkload == nil {
		return false
	}
	for _, s := range c.SharedWorkload.WorkspaceScopes {
		if s.ModuleID == "P1" && s.ApplicationID == bioreDailyApp && s.BrandID == bioreToolkitBrand {
			return true
		}
	}
	return false
}

func pinBioreReportRules(tx *gorm.DB, taskKey string, required bool) (bioreRulePointer, error) {
	var pin bioreRulePointer
	var installed int64
	if tx.Dialector.Name() == "postgres" {
		if err := tx.Model(&SchemaMigration{}).Where("version = ?", bioreRulesSchema).Count(&installed).Error; err != nil {
			return pin, err
		}
	}
	if installed == 0 {
		if required {
			return pin, fail("REPORT_RULES_UNAVAILABLE", 503)
		}
		return pin, nil
	}
	err := tx.Take(&pin, "id = ?", taskKey).Error
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return pin, err
	}
	var head bioreRulePointer
	if err := tx.Take(&head, "id = ?", "active").Error; err != nil {
		return pin, err
	}
	if head.Version == "" {
		return pin, nil
	}
	head.ID = taskKey
	if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&head).Error; err != nil {
		return pin, err
	}
	err = tx.Take(&pin, "id = ?", taskKey).Error
	return pin, err
}

func (a *App) readBioreReportRules(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	scope, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	if !scope.bioreDaily() {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
	task := r.PathValue("task_id")
	if !validID(task) || r.URL.RawQuery != "" {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	out := bioreRuleEnvelope{BrandID: scope.brand, ApplicationID: scope.app, TaskID: task}
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		row, err := findWorkspace(tx, scope, task)
		if err != nil {
			return err
		}
		if err := scope.authorize(tx, row.EmployeeID, "execute"); err != nil {
			return err
		}
		if err := scope.checkBinding(tx, row, true); err != nil {
			return err
		}
		pin, err := pinBioreReportRules(tx, row.TaskKey, true)
		if err != nil {
			return err
		}
		if pin.Version == "" {
			return fail("REPORT_RULES_NOT_PUBLISHED", 409)
		}
		var record bioreRuleVersion
		if err := tx.Take(&record, "version = ?", pin.Version).Error; err != nil {
			return err
		}
		if json.Unmarshal([]byte(record.Files), &out.Files) != nil {
			return fail("REPORT_RULES_INTEGRITY_ERROR", 503)
		}
		sha, err := bioreRuleDigest(out.Files)
		if err != nil || sha != pin.SHA256 || sha != record.SHA256 {
			return fail("REPORT_RULES_INTEGRITY_ERROR", 503)
		}
		out.Version, out.SHA256 = pin.Version, sha
		return nil
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, Result{Status: 200, Body: out})
}
