package core

import (
	"errors"

	"gorm.io/gorm"
)

// CheckSITWorkstationSchema verifies that an expired activation can restart safely.
func CheckSITWorkstationSchema(db *gorm.DB) error {
	for _, schema := range []struct {
		model    any
		version  string
		validate func(*gorm.DB) error
	}{
		{&reviewSchedule{}, scheduleSchema, validateScheduleSchema},
		{&FeedbackRecord{}, feedbackSchema, validateFeedbackSchema},
		{&employeeFeedback{}, feedbackScopeSchema, validateFeedbackScope},
	} {
		ready, err := taskWorkspaceMigrationStatus(db, schema.model, schema.version, schema.validate)
		if err != nil {
			return err
		}
		if !ready {
			return errors.New("WORKSTATION_SCHEMA_NOT_READY")
		}
	}
	return nil
}

// ApplySITWorkstationSchema installs only the employee workstation schemas.
func ApplySITWorkstationSchema(c Config, db *gorm.DB) (string, error) {
	h := c.HA
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil || fingerprint != sitWorkspaceDBFingerprint || h == nil ||
		h.ExpectedDatabaseFingerprint != fingerprint || h.ClusterID != sitWorkspaceCluster ||
		h.DeploymentEnvironment != "sit" || db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSTATION_SCHEMA_TARGET_MISMATCH", errors.New("unexpected workstation schema target")
	}
	_, err = runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) {
		return "", installWorkstationSchemas(tx)
	})
	if err != nil {
		return "WORKSTATION_SCHEMA_FAILED", err
	}
	return "WORKSTATION_SCHEMA_READY", nil
}

func installWorkstationSchemas(tx *gorm.DB) error {
	if err := checkHASchema(tx); err != nil {
		return err
	}
	ready, err := taskWorkspaceMigrationStatus(tx, &serviceTaskBinding{}, bindingSchema, validateTaskBindingSchema)
	if err != nil {
		return err
	}
	if !ready {
		return errors.New("TASK_BINDING_MIGRATION_REQUIRED")
	}
	if err := installTaskWorkspaceSchema(tx, &reviewSchedule{}, scheduleSchema, validateScheduleSchema); err != nil {
		return err
	}
	return migrateEmployeeFeedback(tx)
}
