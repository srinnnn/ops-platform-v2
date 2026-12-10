// Read-only compatibility with the already deployed company 0026 ledger.
// This module cannot create, alter, migrate, read or submit preset contents.
package core

import (
	"gorm.io/gorm"
	"strings"
)

const workflowTemplatePresetSchema = "0026_workflow_template_presets"

type workflowTemplatePresetStorage struct {
	ID     string  `gorm:"primaryKey;size:128"`
	Preset *string `gorm:"type:text"`
}

func (workflowTemplatePresetStorage) TableName() string { return "workflow_templates" }

func validateWorkflowTemplatePresetSchema(db *gorm.DB) error {
	if err := validateWorkflowTemplateSchema(db); err != nil {
		return err
	}
	if err := db.Take(&SchemaMigration{}, "version = ?", workflowTemplateSchema).Error; err != nil {
		return fail("WORKFLOW_TEMPLATE_PRESET_SCHEMA_INCOMPLETE", 503)
	}
	columns, err := db.Migrator().ColumnTypes(&workflowTemplatePresetStorage{})
	if err != nil {
		return err
	}
	primary, preset := false, false
	for _, c := range columns {
		if c.Name() == "id" {
			value, known := c.PrimaryKey()
			primary = known && value
		}
		if c.Name() == "preset" {
			nullable, known := c.Nullable()
			preset = known && nullable && strings.EqualFold(c.DatabaseTypeName(), "text")
		}
	}
	if primary && preset {
		return nil
	}
	return fail("WORKFLOW_TEMPLATE_PRESET_SCHEMA_INCOMPLETE", 503)
}
