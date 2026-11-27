package core

import (
	"errors"
	"reflect"

	"gorm.io/driver/mysql"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/schema"
)

// saveRevision persists an existing record whose Revision was incremented once.
// Keep the caller's transaction and row locks; the revision predicate also
// prevents stale writes without relying on process-local serialization. Unlike
// Save, this operation never inserts when a row was concurrently removed.
func saveRevision(tx *gorm.DB, value any) error {
	statement := &gorm.Statement{DB: tx}
	if err := statement.Parse(value); err != nil {
		return err
	}
	rv := reflect.Indirect(reflect.ValueOf(value))
	if !rv.IsValid() || rv.Kind() != reflect.Struct || len(statement.Schema.PrimaryFields) == 0 {
		return errors.New("REVISION_MODEL_INVALID")
	}
	revisionField := statement.Schema.LookUpField("Revision")
	if revisionField == nil || revisionField.FieldType.Kind() != reflect.Int64 {
		return errors.New("REVISION_MODEL_INVALID")
	}
	v, _ := revisionField.ValueOf(tx.Statement.Context, rv)
	next, ok := v.(int64)
	if !ok || next < 2 {
		return fail("REVISION_CONFLICT", 409)
	}
	conditions := []clause.Expression{clause.Eq{Column: clause.Column{Name: revisionField.DBName}, Value: next - 1}}
	for _, field := range statement.Schema.PrimaryFields {
		key, zero := field.ValueOf(tx.Statement.Context, rv)
		if zero {
			return errors.New("REVISION_PRIMARY_KEY_REQUIRED")
		}
		conditions = append(conditions, clause.Eq{Column: clause.Column{Name: field.DBName}, Value: key})
	}
	columns := []string{}
	for _, field := range statement.Schema.Fields {
		if field.DBName != "" && !field.PrimaryKey && field.Updatable {
			columns = append(columns, field.DBName)
		}
	}
	result := tx.Model(value).Where(clause.And(conditions...)).Select(columns).Updates(value)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return fail("REVISION_CONFLICT", 409)
	}
	return nil
}

// identifierKeyset centralizes bytewise ID ordering; column is a fixed Core name.
func identifierKeyset(tx *gorm.DB, after string) *gorm.DB {
	expression := "ap.id COLLATE BINARY"
	switch tx.Dialector.Name() {
	case "mysql":
		expression = "ap.id COLLATE utf8mb4_bin"
	case "postgres":
		expression = "ap.id COLLATE \"C\""
	}
	return tx.Where(expression+" > ?", after).Order(expression + " ASC")
}

// JSON and encrypted envelopes may exceed MySQL TEXT's 64KiB capacity.
// Preserve API limits and semantic text serialization on both engines.
type portableMySQL struct{ gorm.Dialector }

func (d portableMySQL) DataTypeOf(field *schema.Field) string {
	if field.TagSettings["TYPE"] == "text" {
		return "longtext"
	}
	return d.Dialector.DataTypeOf(field)
}

func (d portableMySQL) Migrator(db *gorm.DB) gorm.Migrator {
	m := d.Dialector.Migrator(db).(mysql.Migrator)
	m.Migrator.Config.Dialector = d
	return m
}

func (d portableMySQL) Translate(err error) error {
	// Preserve the underlying driver's optional GORM error classification.
	if translator, ok := d.Dialector.(gorm.ErrorTranslator); ok {
		return translator.Translate(err)
	}
	return err
}
