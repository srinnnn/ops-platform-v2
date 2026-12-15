package core

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"time"

	"gorm.io/gorm"
)

const CurrentSchemaVersion = "0008_audit_dashboard"
const uacDomainAccountSchemaVersion = "0007_uac_domain_accounts"
const receiptSchemaVersion = "0006_operation_receipts"
const bootstrapSchemaVersion = "0005_bootstrap_gate"
const fileUploadSchemaVersion = "0004_file_upload_intents"
const brandSchemaVersion = "0003_brand_master"
const haSchemaVersion = "0002_core_ha"

const postgresMigrationLock int64 = 730020

var RuntimeSourceVersion = "unversioned"

// migrateCore is a dedicated CLI operation. It never creates a database or
// silently repairs an unknown/partial ledger. MySQL DDL is NOT atomic.
func migrateCoreBase(db *gorm.DB) error {
	tables, err := db.Migrator().GetTables()
	if err != nil {
		return err
	}
	hasLedger := db.Migrator().HasTable(&SchemaMigration{})
	old, ha, brand, upload, bootstrap, receipts, uac, current := false, false, false, false, false, false, false, false
	bindings, workspaces, reviewSessions, bioreRules := false, false, false, false
	dictionary := false
	schedules := false
	notifications, notificationRequests := false, false
	displayNames, devices, feishuIdentities := false, false, false
	if hasLedger {
		var rows []SchemaMigration
		if err = db.Find(&rows).Error; err != nil {
			return err
		}
		for _, r := range rows {
			switch r.Version {
			case feishuIdentitySchema:
				feishuIdentities = true
			case employeeDeviceBindingSchema:
				devices = true
			case executionDisplayNameSchema:
				displayNames = true
			case taskNotificationSchema:
				notifications = true
			case taskNotificationRequestSchema:
				notificationRequests = true
			case "0001_core_go":
				old = true
			case haSchemaVersion:
				ha = true
			case brandSchemaVersion:
				brand = true
			case fileUploadSchemaVersion:
				upload = true
			case bootstrapSchemaVersion:
				bootstrap = true
			case receiptSchemaVersion:
				receipts = true
			case uacDomainAccountSchemaVersion:
				uac = true
			case CurrentSchemaVersion:
				current = true
			case bindingSchema:
				bindings = true
			case feedbackScopeSchema:
				if err := validateFeedbackScope(db); err != nil {
					return err
				}
				if err := db.Take(&SchemaMigration{}, "version = ?", feedbackSchema).Error; err != nil {
					return err
				}
			case feedbackSchema:
				if err := validateFeedbackSchema(db); err != nil {
					return err
				}
			case workspaceSchema:
				workspaces = true
				if err := validateTaskWorkspaceSchema(db); err != nil {
					return err
				}
			case scheduleSchema:
				schedules = true
				if err := validateScheduleSchema(db); err != nil {
					return err
				}
			case reviewSessionSchema:
				reviewSessions = true
			case bioreRulesSchema:
				bioreRules = true
			case brandConfirmationSchemaVersion:
				// Validated by migrateCore.
			case grantValiditySchemaVersion:
				// Validated by migrateCore after the base schema.
			case workflowTemplateSchema:
				if err := validateWorkflowTemplateSchema(db); err != nil {
					return err
				}
			case workflowTemplatePresetSchema:
				if err := validateWorkflowTemplatePresetSchema(db); err != nil {
					return err
				}
			case FieldDictionarySchemaVersion:
				dictionary = true
			default:
				return errors.New("UNKNOWN_SCHEMA_VERSION")
			}
		}
		if !old || (brand && !ha) || (upload && !brand) || (bootstrap && !upload) || (receipts && !bootstrap) || (uac && !receipts) || (current && !uac) || (dictionary && !current) {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
	}
	if !hasLedger && len(tables) > 0 {
		return errors.New("MIGRATION_REQUIRES_EMPTY_DEDICATED_DATABASE")
	}
	target := db
	if db.Dialector.Name() == "mysql" {
		target = db.Set("gorm:table_options", "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin").Session(&gorm.Session{})
	}
	base := append(modelList(), &SchemaMigration{})
	extra := []any{&CursorConsumption{}, &HAContract{}, &HASecret{}}
	allowed := map[string]bool{}
	knownModels := append(append(base, extra...), &employeeFeedback{}, &BrandSearchClaim{}, &FileUploadIntent{}, &BootstrapGate{})
	knownModels = append(knownModels, &UACDomainAccount{}, &serviceTaskBinding{}, &reviewSessionGrant{}, &reviewSchedule{}, &serviceTaskWorkspace{})
	knownModels = append(knownModels, operationReceiptModels()...)
	knownModels = append(knownModels, &serviceTaskWorkspace{}, &bioreRuleVersion{}, &bioreRulePointer{})
	knownModels = append(knownModels, &antaImage{}, &antaImageBinding{})
	knownModels = append(knownModels, &workflowTemplate{})
	knownModels = append(knownModels, &TaskNotification{}, &TaskNotificationRecipientBinding{}, &taskNotificationRequest{})
	knownModels = append(knownModels, &executionDisplayName{}, &employeeDeviceBinding{}, &TrustedEmployeeNumber{}, &FeishuIdentityState{})
	for _, model := range append(knownModels, fieldDictionaryModels()...) {
		st := &gorm.Statement{DB: db}
		if e := st.Parse(model); e != nil {
			return e
		}
		allowed[st.Schema.Table] = true
	}
	for _, table := range tables {
		if !allowed[table] {
			return errors.New("MIGRATION_UNKNOWN_TABLE")
		}
	}
	if feishuIdentities {
		if err := validateFeishuIdentitySchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&TrustedEmployeeNumber{}) || db.Migrator().HasTable(&FeishuIdentityState{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if devices {
		if !current {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
		if err := validateEmployeeDeviceBindingSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&employeeDeviceBinding{}) {
		return errors.New("EMPLOYEE_DEVICE_SCHEMA_INCOMPLETE")
	}
	if notificationRequests && !notifications || notifications && !current {
		return errors.New("MIGRATION_LEDGER_INVALID")
	}
	if displayNames {
		if !current {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
		if err := validateExecutionDisplayNameSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&executionDisplayName{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if notifications {
		if err := validateTaskNotificationSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&TaskNotification{}) || db.Migrator().HasTable(&TaskNotificationRecipientBinding{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if notificationRequests {
		if err := validateTaskNotificationRequestSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&taskNotificationRequest{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	images, imageBinding := db.Migrator().HasTable(&antaImage{}), db.Migrator().HasTable(&antaImageBinding{})
	if images != imageBinding {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if images {
		if !current {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
		if err := validateInstalledAntaImages(db); err != nil {
			return err
		}
	}

	for _, model := range fieldDictionaryModels() {
		if !dictionary && db.Migrator().HasTable(model) {
			return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
		}
	}
	if bindings {
		if !current {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
		if err := validateTaskBindingSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&serviceTaskBinding{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if workspaces {
		if !bindings {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
		if err := validateTaskWorkspaceSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&serviceTaskWorkspace{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if bioreRules {
		if !workspaces {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
		if err := validateBioreRuleSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&bioreRuleVersion{}) || db.Migrator().HasTable(&bioreRulePointer{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if schedules && !bindings || !schedules && db.Migrator().HasTable(&reviewSchedule{}) {
		return errors.New("REVIEW_SCHEDULE_MIGRATION_INCONSISTENT")
	}
	if reviewSessions {
		if !bindings {
			return errors.New("MIGRATION_LEDGER_INVALID")
		}
		if err := validateReviewSessionSchema(db); err != nil {
			return err
		}
	} else if db.Migrator().HasTable(&reviewSessionGrant{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if dictionary {
		if err := validateFieldDictionarySchema(db); err != nil {
			return err
		}
	}
	if (!upload && db.Migrator().HasTable(&FileUploadIntent{})) ||
		(!bootstrap && db.Migrator().HasTable(&BootstrapGate{})) ||
		(!uac && db.Migrator().HasTable(&UACDomainAccount{})) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if !receipts {
		for _, model := range operationReceiptModels() {
			if db.Migrator().HasTable(model) {
				return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
			}
		}
	}
	if brand {
		for _, model := range append(base, extra...) {
			if !db.Migrator().HasTable(model) {
				return errors.New("SCHEMA_INCOMPLETE")
			}
		}
		if err := validateBrandMasterSchema(db); err != nil {
			return err
		}
		if upload {
			if err := validateFileUploadSchema(db); err != nil {
				return err
			}
			if !bootstrap {
				return migrateBootstrapAndReceipts(target)
			}
			if err := validateBootstrapGateSchema(db); err != nil {
				return err
			}
			if receipts {
				if err := validateOperationReceiptSchema(db); err != nil {
					return err
				}
				if !uac {
					return migrateUACAndAuditDashboard(target)
				}
				if err := validateUACDomainAccountSchema(db); err != nil {
					return err
				}
				if current {
					return validateAuditDashboardSchema(db)
				}
				return migrateAuditDashboard(target)
			}
			return migrateReceiptsAndDomainAccounts(target)
		}
		return migrateUploadBootstrapAndReceipts(target)
	}
	if ha {
		for _, model := range append(base, extra...) {
			if !db.Migrator().HasTable(model) {
				return errors.New("SCHEMA_INCOMPLETE")
			}
		}
		// A prior interrupted brand DDL must be inspected, never auto-repaired.
		if db.Migrator().HasTable(&BrandSearchClaim{}) {
			return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
		}
		for _, column := range brandMasterColumns {
			if db.Migrator().HasColumn(&Brand{}, column) {
				return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
			}
		}
		if err := migrateBrandMaster(target, false); err != nil {
			return err
		}
		return migrateUploadBootstrapAndReceipts(target)
	}
	if old {
		for _, model := range base {
			if !db.Migrator().HasTable(model) {
				return errors.New("SCHEMA_INCOMPLETE")
			}
		}
		for _, model := range extra {
			if db.Migrator().HasTable(model) {
				return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
			}
		}
	}
	if db.Migrator().HasTable(&BrandSearchClaim{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if !old {
		if err = target.Transaction(func(tx *gorm.DB) error {
			if e := tx.AutoMigrate(base...); e != nil {
				return e
			}
			return tx.Create(&SchemaMigration{Version: "0001_core_go", AppliedAt: now()}).Error
		}); err != nil {
			return err
		}
	}
	if err = target.Transaction(func(tx *gorm.DB) error {
		// Upgrade every existing time column to the adapter's explicit microsecond precision.
		if tx.Dialector.Name() == "mysql" {
			for _, model := range base {
				typ := reflect.TypeOf(model).Elem()
				for i := 0; i < typ.NumField(); i++ {
					f := typ.Field(i)
					t := f.Type
					if t.Kind() == reflect.Ptr {
						t = t.Elem()
					}
					if t == reflect.TypeOf(time.Time{}) || strings.Contains(f.Tag.Get("gorm"), "type:text") {
						if (typ == reflect.TypeOf(Brand{}) && f.Name == "Aliases" || typ == reflect.TypeOf(Grant{}) && f.Name == "StartsAt") && !tx.Migrator().HasColumn(model, f.Name) {
							continue
						}
						if e := tx.Migrator().AlterColumn(model, f.Name); e != nil {
							return e
						}
					}
				}
			}
		}
		if e := tx.AutoMigrate(extra...); e != nil {
			return e
		}
		return tx.Create(&SchemaMigration{Version: haSchemaVersion, AppliedAt: now()}).Error
	}); err != nil {
		return err
	}
	// Fresh initialization and legacy 0001 fixtures may already have additive
	// model columns; known 0002 upgrades above require all columns to be absent.
	if err := migrateBrandMaster(target, true); err != nil {
		return err
	}
	return migrateUploadBootstrapAndReceipts(target)
}

func migrateUploadBootstrapAndReceipts(db *gorm.DB) error {
	if err := migrateFileUploadIntents(db); err != nil {
		return err
	}
	return migrateBootstrapAndReceipts(db)
}

func migrateBootstrapAndReceipts(db *gorm.DB) error {
	if err := migrateBootstrapGate(db); err != nil {
		return err
	}
	return migrateReceiptsAndDomainAccounts(db)
}

func migrateReceiptsAndDomainAccounts(db *gorm.DB) error {
	if err := migrateOperationReceipts(db); err != nil {
		return err
	}
	return migrateUACAndAuditDashboard(db)
}

func migrateUACAndAuditDashboard(db *gorm.DB) error {
	if err := migrateUACDomainAccounts(db); err != nil {
		return err
	}
	return migrateAuditDashboard(db)
}

// Acquire a session-scoped advisory lock on one pinned database connection.
// Never retry DDL or claim rollback of MySQL's implicit commits.
func withMigrationLock(db *gorm.DB, apply func(*gorm.DB) error) error {
	if db.Dialector.Name() == "sqlite" {
		return apply(db)
	}
	return db.Connection(func(conn *gorm.DB) error {
		// Connection pins the physical connection but returns a mutable GORM
		// statement. Clone per query so the lock SELECT cannot contaminate DDL.
		conn = conn.Session(&gorm.Session{NewDB: true})
		switch conn.Dialector.Name() {
		case "mysql":
			var acquired int
			if err := conn.Raw("SELECT GET_LOCK(?, 0)", "ops-core-schema").Scan(&acquired).Error; err != nil {
				return err
			}
			if acquired != 1 {
				return errors.New("MIGRATION_ALREADY_RUNNING")
			}
			defer releaseMigrationLock(conn, "SELECT RELEASE_LOCK(?)", "ops-core-schema")
		case "postgres":
			var acquired bool
			if err := conn.Raw("SELECT pg_try_advisory_lock(?)", postgresMigrationLock).Scan(&acquired).Error; err != nil {
				return err
			}
			if !acquired {
				return errors.New("MIGRATION_ALREADY_RUNNING")
			}
			defer releaseMigrationLock(conn, "SELECT pg_advisory_unlock(?)", postgresMigrationLock)
		default:
			return errors.New("UNSUPPORTED_DATABASE_DRIVER")
		}
		return apply(conn)
	})
}

// Advisory locks are session-scoped and must be released even after command cancellation.
func releaseMigrationLock(conn *gorm.DB, query string, arg any) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(conn.Statement.Context), 5*time.Second)
	defer cancel()
	// The CLI closes its database pool after the command returns.
	_ = conn.WithContext(ctx).Exec(query, arg).Error
}
