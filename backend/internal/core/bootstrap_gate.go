package core

import (
	"errors"
	"slices"

	"gorm.io/gorm"
)

const bootstrapGateID = 1

// BootstrapGate records consumption of the initial-admin command. Employee
// administration continues to support any number of authorized superadmins.
type BootstrapGate struct {
	ID        int  `gorm:"primaryKey;autoIncrement:false"`
	Completed bool `gorm:"not null"`
}

func claimBootstrapGate(tx *gorm.DB) error {
	// The conditional write is first, so SQLite does not need to promote a
	// read transaction. MySQL and PostgreSQL serialize on the singleton row.
	result := tx.Model(&BootstrapGate{}).Where("id = ? AND completed = ?", bootstrapGateID, false).Update("completed", true)
	if result.Error != nil {
		return result.Error
	}
	switch result.RowsAffected {
	case 1:
		return validateBootstrapGate(tx)
	case 0:
		var gate BootstrapGate
		err := tx.First(&gate, "id = ?", bootstrapGateID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
		if err != nil {
			return err
		}
		if gate.Completed {
			return fail("BOOTSTRAP_ALREADY_COMPLETED", 409)
		}
	}
	return errors.New("SCHEMA_INCOMPLETE")
}

func migrateBootstrapGate(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		var employee Employee
		err := tx.Select("id").First(&employee).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := tx.Migrator().CreateTable(&BootstrapGate{}); err != nil {
			return err
		}
		if err := tx.Create(&BootstrapGate{ID: bootstrapGateID, Completed: err == nil}).Error; err != nil {
			return err
		}
		if err := validateBootstrapGateSchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: bootstrapSchemaVersion, AppliedAt: now()}).Error
	})
}

func validateBootstrapGateSchema(db *gorm.DB) error {
	var primary []string
	if db.Dialector.Name() == "sqlite" {
		if err := db.Raw("SELECT name FROM pragma_table_info('bootstrap_gates') WHERE pk > 0").Scan(&primary).Error; err != nil {
			return err
		}
	} else {
		columns, err := db.Migrator().ColumnTypes(&BootstrapGate{})
		if err != nil {
			return err
		}
		for _, col := range columns {
			if isPrimary, known := col.PrimaryKey(); known && isPrimary {
				primary = append(primary, col.Name())
			}
		}
	}
	if !slices.Equal(primary, []string{"id"}) {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	return validateBootstrapGate(db)
}

func validateBootstrapGate(db *gorm.DB) error {
	var rows []struct {
		ID        int
		Completed *bool
	}
	if err := db.Model(&BootstrapGate{}).Select("id", "completed").Limit(2).Find(&rows).Error; err != nil {
		return err
	}
	if len(rows) != 1 || rows[0].ID != bootstrapGateID || rows[0].Completed == nil {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	return nil
}
