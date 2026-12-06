package core

import (
	"errors"
	"gorm.io/gorm"
)

const bioreRulesSchema = "0013_biore_report_rules"

type bioreRuleVersion struct {
	Version string        `gorm:"primaryKey;size:128"`
	SHA256  string        `gorm:"not null;size:64"`
	Files   workspaceJSON `gorm:"not null"`
}

// "active" is the published version. Every other ID is a scoped task-key digest.
type bioreRulePointer struct {
	ID      string `gorm:"primaryKey;size:64"`
	Version string `gorm:"not null;size:128"`
	SHA256  string `gorm:"not null;size:64"`
}

func validateBioreRuleSchema(db *gorm.DB) error {
	for _, check := range []struct {
		model   any
		key     string
		columns []string
	}{
		{&bioreRuleVersion{}, "version", []string{"version", "sha256", "files"}},
		{&bioreRulePointer{}, "id", []string{"id", "version", "sha256"}},
	} {
		cols, err := db.Migrator().ColumnTypes(check.model)
		if err != nil {
			return err
		}
		present := make(map[string]bool)
		var primary []string
		for _, col := range cols {
			present[col.Name()] = true
			if pk, known := col.PrimaryKey(); known && pk {
				primary = append(primary, col.Name())
			}
		}
		if len(primary) != 1 || primary[0] != check.key {
			return errors.New("REPORT_RULES_SCHEMA_INCOMPLETE")
		}
		for _, name := range check.columns {
			if !present[name] {
				return errors.New("REPORT_RULES_SCHEMA_INCOMPLETE")
			}
		}
	}
	return nil
}
