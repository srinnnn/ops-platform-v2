package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/srinnnn/ops-core/internal/core"
	"github.com/srinnnn/ops-core/internal/logging"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"gorm.io/gorm"
)

var sourceCommit = "unversioned"

// startupFailure is constructed only from fixed codes at serve startup boundaries.
type startupFailure string

func (e startupFailure) Error() string { return string(e) }

func stderrCode(err error) string {
	if code, ok := err.(startupFailure); ok {
		return string(code)
	}
	return "OPERATION_FAILED"
}

var sitSourceRestoreComplete = errors.New("SIT_SOURCE_RESTORED")

func main() {
	if e := run(os.Args[1:]); e != nil {
		if e == sitSourceRestoreComplete {
			// The controller now removes the one-time marker and deploys the previous
			// image. run has closed the DB and has not started listeners or workers.
			ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			fmt.Fprintln(os.Stdout, "SIT_SOURCE_RESTORED")
			<-ctx.Done()
			return
		}
		// Configuration, driver and credential-provider errors are never printed.
		fmt.Fprintln(os.Stderr, stderrCode(e))
		os.Exit(1)
	}
}

func run(args []string) error {
	core.RuntimeSourceVersion = sourceCommit
	flags := flag.NewFlagSet("ops-core", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	approvedSource := flags.String("sit127-source", "", "Approved full Shanghai SIT build revision")
	config := flags.String("config", "", "Nonsecret configuration JSON path")
	command := flags.String("command", "serve", "serve, bee-start, migrate, migrate-review-sessions, cleanup-auth, bootstrap-admin, register-uac-domain-account, uac-domain-account-registration, revoke-uac-domain-account, uac-operator-identity, database-fingerprint, register-ha-contract, renew-ha-contract, inspect-local-files, recover-local-uploads, initialize-brand-master, import-field-dictionary, publish-field-dictionary, migrate-biore-report-rules, publish-biore-report-rules, version")
	listen := flags.String("listen", "127.0.0.1:8000", "HTTP bind IP and port (default loopback)")
	allowNonLoopback := flags.Bool("allow-non-loopback", false, "Allow an explicitly configured non-loopback listener")
	employee := flags.String("employee-id", "", "Verified employee identifier")
	name := flags.String("name", "", "Employee display name")
	issuer := flags.String("issuer", "", "Verified issuer")
	subject := flags.String("subject", "", "Verified subject (not a token)")
	domainAccount := flags.String("domain-account", "", "Verified employee domain account")
	registrationID := flags.String("registration-id", "", "Exact version of the pending UAC registration")
	reason := flags.String("reason", "", "Approved reason code")
	dictionaryVersion := flags.String("dictionary-version", "", "Immutable dictionary version")
	dictionarySource := flags.String("dictionary-source", "", "Local import descriptor JSON")
	dictionaryActive := flags.String("expected-active-version", "", "Expected active version before the publication")
	rulesDirectory := flags.String("rules-directory", "", "Local directory with the three approved Bioré report rule files")
	rulesVersion := flags.String("rules-version", "", "Immutable Bioré report rule version")
	dryRun := flags.Bool("dry-run", false, "Preview the brand master initialization")
	execute := flags.Bool("execute", false, "Apply the brand master initialization")
	expectedDatabase := flags.String("expected-database-fingerprint", "", "Approved target database fingerprint")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 {
		return errors.New("COMMAND_INVALID")
	}
	beeStart := *command == "bee-start"
	if beeStart {
		*command = "serve"
	}
	dictionaryCommand := *command == "import-field-dictionary" || *command == "publish-field-dictionary"
	ruleCommand := *command == "migrate-biore-report-rules" || *command == "publish-biore-report-rules"
	reviewSessionMigration := *command == "migrate-review-sessions"
	if reviewSessionMigration && *expectedDatabase == "" {
		return errors.New("REVIEW_SESSION_DATABASE_CONFIRMATION_REQUIRED")
	}
	if core.BasePlatformDelivery() && (ruleCommand || dictionaryCommand) {
		return errors.New("BASE_PLATFORM_BUSINESS_COMMAND_FORBIDDEN")
	}
	if !ruleCommand && (*rulesDirectory != "" || *rulesVersion != "") {
		return errors.New("COMMAND_INVALID")
	}
	if *command == "initialize-brand-master" {
		if *dryRun == *execute || (*execute && *expectedDatabase == "") {
			return errors.New("BRAND_INITIALIZATION_MODE_REQUIRED")
		}
	} else if *dryRun || *execute || (!dictionaryCommand && !ruleCommand && !reviewSessionMigration && *expectedDatabase != "") {
		return errors.New("COMMAND_INVALID")
	}
	if !dictionaryCommand && (*dictionaryVersion != "" || *dictionarySource != "" || (!ruleCommand && *dictionaryActive != "")) {
		return errors.New("COMMAND_INVALID")
	}
	if *command == "version" {
		fmt.Println("ops-core Go source=" + sourceCommit)
		return nil
	}
	if *command == "uac-operator-identity" {
		identity, err := core.UACRegistrationOperator()
		if err != nil {
			return err
		}
		fmt.Println(identity)
		return nil
	}
	if *config == "" {
		if *command == "serve" {
			return startupFailure("CONFIGURATION_REQUIRED")
		}
		return errors.New("CONFIGURATION_REQUIRED")
	}
	c, e := core.LoadConfig(*config)
	if e != nil {
		if *command == "serve" {
			switch e.Error() {
			case "CONFIGURATION_UNAVAILABLE":
				return startupFailure("CONFIGURATION_UNAVAILABLE")
			case "BEE_PUBLIC_ORIGIN_REQUIRED":
				return startupFailure("BEE_PUBLIC_ORIGIN_REQUIRED")
			case "BEE_PUBLIC_ORIGIN_INVALID":
				return startupFailure("BEE_PUBLIC_ORIGIN_INVALID")
			default:
				return startupFailure("CONFIGURATION_INVALID")
			}
		}
		return errors.New("CONFIGURATION_INVALID")
	}
	if ruleCommand {
		if *employee != "" || *name != "" || *issuer != "" || *subject != "" || *registrationID != "" || *domainAccount != "" {
			return errors.New("COMMAND_INVALID")
		}
		var change *core.BioreRuleChange
		if *command == "publish-biore-report-rules" {
			if *rulesDirectory == "" || *rulesVersion == "" || *reason == "" {
				return errors.New("COMMAND_INVALID")
			}
			change = &core.BioreRuleChange{Version: *rulesVersion, Directory: *rulesDirectory, ExpectedActive: *dictionaryActive, Reason: *reason}
		} else if *rulesDirectory != "" || *rulesVersion != "" || *dictionaryActive != "" || *reason != "" {
			return errors.New("COMMAND_INVALID")
		}
		return maintainBioreRules(c, *expectedDatabase, change)
	}
	var sourceJobMarker string
	switch *command {
	case "sit127-check", "sit127-apply", "sit127-restore":
		if *approvedSource != sourceCommit || *config != "/etc/ops-core/config.json" {
			return errors.New("COMMAND_INVALID")
		}
		release := beeReleaseFromEnvironment()
		if sitSourceJobMarked(release.renewal) {
			op, err := sitSourceJobOperation(c, release.renewal)
			if err != nil || flags.NFlag() != 3 || (*command != "sit127-check" && *command != "sit127-"+op) ||
				release.validateBaseAutomaticRelease(os.Getenv("OPS_CORE_SIT_FIRST_INIT"), os.Getenv("OPS_CORE_SIT_FIRST_ADMIN"), c) != nil {
				return startupFailure("SIT_SOURCE_SCOPE")
			}
			sourceJobMarker = release.renewal
		}
	case "serve", "migrate", "migrate-review-sessions", "cleanup-auth", "bootstrap-admin", "register-uac-domain-account", "uac-domain-account-registration", "revoke-uac-domain-account", "database-fingerprint", "register-ha-contract", "renew-ha-contract", "inspect-local-files", "recover-local-uploads", "initialize-brand-master", "import-field-dictionary", "publish-field-dictionary":
	default:
		return errors.New("UNKNOWN_COMMAND")
	}

	if *command == "initialize-brand-master" && *expectedDatabase != "" {
		fingerprint, err := core.DatabaseFingerprint(c)
		if err != nil || fingerprint != *expectedDatabase {
			return errors.New("BRAND_INITIALIZATION_DATABASE_MISMATCH")
		}
	}
	if reviewSessionMigration {
		fingerprint, err := core.DatabaseFingerprint(c)
		if err != nil || fingerprint != *expectedDatabase {
			return errors.New("REVIEW_SESSION_DATABASE_MISMATCH")
		}
	}
	if *command == "serve" {
		var release *beeReleaseStartup
		if beeStart {
			request := os.Getenv("OPS_CORE_SIT_FIRST_INIT")
			admin := os.Getenv("OPS_CORE_SIT_FIRST_ADMIN")
			release = beeReleaseFromEnvironment()
			if sitSourceJobMarked(release.renewal) && *config != "/etc/ops-core/config.json" {
				return startupFailure("SIT_SOURCE_SCOPE")
			}
			if err := release.validateBaseAutomaticRelease(request, admin, c); err != nil {
				return err
			}
			if release.workstationSchema != "" && (request != "" || admin != "" || release.workspaceActivation != "") {
				return startupFailure("SIT_RELEASE_REQUEST_CONFLICT")
			}
			if err := release.validateWorkspaceRequest(request != "" || admin != ""); err != nil {
				return err
			}
			if request != "" || admin != "" {
				if (request != "" && admin != "") || release.renewal != "" {
					return startupFailure("SIT_RELEASE_REQUEST_CONFLICT")
				}
				if _, err := validatedListenAddress(c, *listen, *allowNonLoopback); err != nil {
					return err
				}
				if err := prepareFirstRelease(c, request, admin); err != nil {
					return err
				}
			}
		}
		if release == nil {
			return serve(c, *listen, *allowNonLoopback)
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		return serveReleaseContext(c, *listen, *allowNonLoopback, ctx, release)
	}
	if *command == "database-fingerprint" {
		fingerprint, err := core.DatabaseFingerprint(c)
		if err != nil {
			return errors.New("DATABASE_CONFIGURATION_INVALID")
		}
		fmt.Println(fingerprint)
		return nil
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if *command == "inspect-local-files" {
		if err := core.ValidateFileInventoryConfig(c); err != nil {
			return err
		}
	}
	if *command == "recover-local-uploads" {
		if err := core.ValidateFileUploadRecoveryConfig(c); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var dictionaryActor string
	if dictionaryCommand {
		if *employee != "" {
			return errors.New("COMMAND_INVALID")
		}
		dictionaryActor, e = authorizeDictionaryOperator(c, *expectedDatabase)
		if e != nil {
			return e
		}
	}
	vault, e := core.NewSecretStore(c)
	if e != nil {
		return errors.New("SECRET_PROVIDER_UNAVAILABLE")
	}
	var db *gorm.DB
	if *command == "initialize-brand-master" {
		db, e = core.OpenBrandInitializationDB(c, vault, *dryRun)
	} else {
		db, e = core.OpenDB(c, vault)
	}
	if e != nil {
		return errors.New("DATABASE_UNAVAILABLE")
	}
	if pool, err := db.DB(); err == nil {
		defer pool.Close()
	}
	db = db.WithContext(ctx)
	switch *command {
	case "sit127-check", "sit127-apply", "sit127-restore":
		deadline, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if sourceJobMarker != "" {
			result, err := core.RunSITSourceJob(c, db.WithContext(deadline), vault, *command, *approvedSource, sourceJobMarker)
			if err != nil {
				return sitSourceJobFailure(result)
			}
			code, err := sitSourceJobResult(*command, result)
			if err != nil {
				return err
			}
			fmt.Println(code)
			return nil
		}
		result, err := core.RunSIT127(c, db.WithContext(deadline), vault, *command, *approvedSource)
		if err != nil {
			return startupFailure("SIT127_NOT_CONFIRMED")
		}
		fmt.Println(result)
		return nil
	}
	if reviewSessionMigration {
		if err := core.MigrateReviewSessions(db); err != nil {
			return errors.New("REVIEW_SESSION_MIGRATION_FAILED")
		}
		fmt.Println("REVIEW_SESSION_MIGRATION_APPLIED")
		return nil
	}
	if *command == "inspect-local-files" {
		keys, err := core.InspectLocalFiles(ctx, c, db)
		if err != nil {
			return errors.New("FILE_INVENTORY_UNAVAILABLE")
		}
		report := struct {
			Disposition string   `json:"disposition"`
			StorageKeys []string `json:"unindexed_storage_keys"`
		}{"REVIEW_REQUIRED", keys}
		return json.NewEncoder(os.Stdout).Encode(report)
	}
	if *command == "recover-local-uploads" {
		recovered, err := core.RecoverLocalUploads(ctx, c, db)
		if err != nil {
			return errors.New("FILE_UPLOAD_RECOVERY_INCOMPLETE")
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]int{"recovered": recovered})
	}
	if *command == "register-ha-contract" {
		if e = core.InitializeHAContract(c, db, vault); e != nil {
			return errors.New("HA_CONTRACT_REGISTRATION_FAILED")
		}
		fmt.Println("HA_CONTRACT_REGISTERED")
		return nil
	}
	if *command == "renew-ha-contract" {
		if e = core.RenewHAContract(c, db, vault); e != nil {
			return errors.New("HA_CONTRACT_RENEWAL_FAILED")
		}
		fmt.Println("HA_CONTRACT_RENEWED")
		return nil
	}
	if *command == "migrate" {
		if e = core.Migrate(db); e != nil {
			return errors.New("MIGRATION_FAILED")
		}
		if c.AntaImageBrandID != "" {
			if err := core.MigrateAntaImages(db, c.AntaImageBrandID); err != nil {
				return errors.New("ANTA_IMAGE_MIGRATION_FAILED")
			}
		}
		if err := core.MigrateEmployeeFeedback(db); err != nil {
			return errors.New("FEEDBACK_MIGRATION_FAILED")
		}
		if err := core.MigrateWorkflowTemplates(db); err != nil {
			return errors.New("WORKFLOW_TEMPLATE_MIGRATION_FAILED")
		}
		if err := core.MigrateWorkflowTemplatePresets(db); err != nil {
			return errors.New("WORKFLOW_TEMPLATE_PRESET_MIGRATION_FAILED")
		}
		if err := core.MigrateExecutionDisplayNames(db); err != nil {
			return errors.New("EXECUTION_DISPLAY_NAME_MIGRATION_FAILED")
		}
		if c.EmployeeDeviceBindings {
			if err := core.MigrateEmployeeDeviceBindings(db); err != nil {
				return errors.New("EMPLOYEE_DEVICE_MIGRATION_FAILED")
			}
		}
		if c.TaskNotifications != nil {
			if err := core.MigrateTaskNotifications(db); err != nil {
				return errors.New("TASK_NOTIFICATION_MIGRATION_FAILED")
			}
			if err := core.MigrateTaskNotificationRequests(db); err != nil {
				return errors.New("TASK_NOTIFICATION_REQUEST_MIGRATION_FAILED")
			}
			if err := core.MigrateFeishuEmployeeIdentities(db); err != nil {
				return errors.New("FEISHU_IDENTITY_MIGRATION_FAILED")
			}
		}
		if c.FieldDictionary != nil && c.FieldDictionary.Storage == "postgresql" {
			if err := core.MigrateFieldDictionary(db); err != nil {
				return errors.New("FIELD_DICTIONARY_MIGRATION_FAILED")
			}
		}
		if c.SharedWorkload != nil && c.SharedWorkload.VerifierRef != "" {
			if err := core.MigrateTaskBindings(db); err != nil {
				return errors.New("TASK_BINDING_MIGRATION_FAILED")
			}
			if c.SharedWorkload.WorkspaceEnabled() {
				if err := core.MigrateTaskWorkspaces(db); err != nil {
					return errors.New("TASK_WORKSPACE_MIGRATION_FAILED")
				}
			}
		}
		if c.PortableReviewSessions {
			if err := core.MigrateReviewSessions(db); err != nil {
				return errors.New("REVIEW_SESSION_MIGRATION_FAILED")
			}
		}
		fmt.Println("MIGRATION_APPLIED")
		return nil
	}
	a, e := core.NewApp(c, db, vault, nil)
	if e != nil {
		return errors.New("APPLICATION_CONFIGURATION_INVALID")
	}
	if dictionaryCommand {
		return manageFieldDictionary(db, *command, dictionaryActor, *dictionaryVersion, *dictionarySource, *dictionaryActive, *reason)
	}
	switch *command {
	case "bootstrap-admin":
		e = a.Bootstrap(*employee, *name, *issuer, *subject)
	case "register-uac-domain-account":
		version, err := a.RegisterUACDomainAccount(*employee, *domainAccount)
		if err == nil {
			fmt.Println("UAC_DOMAIN_ACCOUNT_REGISTERED", version)
		}
		return err
	case "uac-domain-account-registration":
		version, err := a.UACDomainAccountRegistration(*employee)
		if err == nil {
			fmt.Println("UAC_DOMAIN_ACCOUNT_REGISTRATION", version)
		}
		return err
	case "revoke-uac-domain-account":
		if e = a.RevokeUACDomainAccount(*employee, *registrationID, *reason); e == nil {
			fmt.Println("UAC_DOMAIN_ACCOUNT_REVOKED")
		}
	case "initialize-brand-master":
		report, err := a.InitializeBrandMaster(*execute, *expectedDatabase)
		if report.TaskID != "" {
			if err := json.NewEncoder(os.Stdout).Encode(report); err != nil {
				return err
			}
		}
		return err
	case "cleanup-auth":
		e = a.CleanupAuth()
	}
	return e
}

func serve(c core.Config, listen string, allowNonLoopback bool) (serveErr error) {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return serveContext(c, listen, allowNonLoopback, ctx)
}

func serveContext(c core.Config, listen string, allowNonLoopback bool, parent context.Context) (serveErr error) {
	return serveReleaseContext(c, listen, allowNonLoopback, parent, nil)
}

func serveReleaseContext(c core.Config, listen string, allowNonLoopback bool, parent context.Context, bee *beeReleaseStartup) (serveErr error) {
	listen, err := validatedListenAddress(c, listen, allowNonLoopback)
	if err != nil {
		return err
	}
	if c.Mode == "production" && c.Logging == nil {
		return startupFailure("LOGGING_CONFIGURATION_REQUIRED")
	}
	base := c
	var workspaceMode string
	var successor core.Config
	if bee != nil {
		workspaceMode = bee.workspaceMode
	}
	if workspaceMode != "" {
		switch workspaceMode {
		case workspacePilotBridge, workspacePilotActive:
			c, successor, err = core.SITPilotWorkspaceProfiles(base)
		case workspacePortableBridge, workspacePortableActive:
			c, successor, err = core.SITPortableReviewProfiles(base)
		case core.FiveScopeBridge, core.FiveScopeActive, core.FiveScopeRestore, core.FiveReleaseBridge, core.FiveReleaseActive, core.FiveReleaseRestore, core.FiveReleaseCompatibleRestore, core.FiveReleasePreviousRestore, core.ANFReviewBridge, core.ANFReviewActive:
			c, successor, err = core.SITFiveWorkspaceProfiles(base)
		case core.HCOClosureBridge, core.HCOClosureActive, core.HCOClosureRestore, core.HCOClosureCompatibleRestore:
			c, successor, err = core.SITHCOClosureProfiles(base)
		default:
			successor, err = core.SITWorkspaceProfile(base)
		}
		if err != nil {
			return startupFailure("WORKSPACE_ROLLOUT_CONFIG_INVALID")
		}
		if workspaceMode == workspaceActive || workspaceMode == workspacePilotActive || workspaceMode == workspacePortableActive || workspaceMode == core.FiveScopeActive || workspaceMode == core.HCOClosureActive || core.IsFiveReleaseMode(workspaceMode) {
			c = successor
		}
	}
	ctx, stop := context.WithCancel(parent)
	defer stop()
	logs := &serviceLogs{stderr: os.Stderr, failed: stop}
	if c.Logging != nil {
		if err := c.Logging.Validate(c.Mode); err != nil {
			return startupFailure("LOGGING_CONFIGURATION_INVALID")
		}
		if bee != nil && !c.Logging.LocalOnly && c.HA != nil && c.HA.ClusterID == "rsc-1zu-ops-core-sit" && c.HA.DeploymentEnvironment == "sit" && c.SecretProvider != nil && c.SecretProvider.Type == "bee-env" {
			logs.logger, err = logging.NewBEESIT(ctx, *c.Logging, os.Getenv("POD_IP"))
		} else {
			logs.logger, err = logging.New(*c.Logging)
		}
		if err != nil {
			return loggingStartupFailure(err)
		}
		defer func() {
			if err := logs.logger.Close(); err != nil && serveErr == nil {
				serveErr = errors.New("LOGGING_CLOSE_FAILED")
			}
		}()
	}
	if c.SharedNASRoot != "" {
		// Verify NFS and atomic publication before the BEE rollout can
		// advance the shared database contract.
		if err := core.ProbeLocalUploadStorage(c); err != nil {
			logs.emit(logging.Error, logging.DependencyFailed, "")
			return startupFailure("FILE_STORAGE_UNSUPPORTED")
		}
	}
	vault, err := core.NewSecretStore(c)
	if err != nil {
		logs.emit(logging.Error, logging.StartupFailed, "")
		return startupFailure("SECRET_PROVIDER_UNAVAILABLE")
	}
	var successorVault core.SecretStore
	fiveScopes := workspaceMode == core.FiveScopeBridge || workspaceMode == core.FiveScopeActive || workspaceMode == core.FiveScopeRestore
	if workspaceMode == workspaceBridge || workspaceMode == workspacePilotBridge || workspaceMode == workspacePortableBridge || fiveScopes {
		successorVault, err = core.NewSecretStore(successor)
		if err != nil {
			return startupFailure("WORKSPACE_ROLLOUT_SECRET_PROVIDER_UNAVAILABLE")
		}
		if _, err := core.ExpectedHAContract(successor, successorVault); err != nil {
			return startupFailure("WORKSPACE_ROLLOUT_CONFIG_INVALID")
		}
	}
	db, err := core.OpenDB(c, vault)
	if err != nil {
		logs.emit(logging.Error, logging.StartupFailed, "")
		return startupFailure(core.DatabaseStartupCode(err))
	}
	if pool, e := db.DB(); e == nil {
		defer pool.Close()
	}
	if bee != nil && bee.renewal != "" {
		renewalConfig, renewalVault := c, vault
		if workspaceMode == workspacePortableBridge {
			// Only a previously activated portable contract may advance at a
			// new source. The fixed pre-activation contract needs no renewal.
			renewalConfig, renewalVault = successor, successorVault
		}
		if err := bee.renewSource(ctx, renewalConfig, db, renewalVault); err != nil {
			if bee.workspaceMode != workspaceBridge || err != startupFailure("SOURCE_RENEW_CONTRACT_MISMATCH") {
				return err
			}
			// An existing bridge can restart after activation with its original
			// source marker still in the Pod environment. The bridge constructor
			// below must verify the exact approved legacy or successor contract.
		}
	}
	if workspaceMode == workspaceActive || workspaceMode == workspacePilotActive || workspaceMode == workspacePortableActive {
		if err := bee.activateWorkspace(ctx, base, successor, db, vault); err != nil {
			return err
		}
	}
	if bee != nil {
		if err := bee.applyWorkstationSchema(ctx, c, db); err != nil {
			return err
		}
	}
	var a *core.App
	switch workspaceMode {
	case workspaceBridge:
		a, err = core.NewSITWorkspaceBridge(base, successor, db.WithContext(ctx), vault, successorVault, nil)
	case workspacePilotBridge:
		a, err = core.NewSITPilotWorkspaceBridge(base, successor, db.WithContext(ctx), vault, successorVault, nil)
	case workspacePortableBridge:
		a, err = core.NewSITPortableReviewBridge(base, successor, db.WithContext(ctx), vault, successorVault, nil)
	case core.FiveScopeBridge, core.FiveScopeActive, core.FiveScopeRestore:
		if workspaceMode != core.FiveScopeBridge {
			if err := bee.switchFiveScopes(ctx, base, successor, db, successorVault); err != nil {
				return err
			}
		}
		if workspaceMode == core.FiveScopeActive && bee.workspaceActivation == "" {
			a, workspaceMode, err = core.NewSITFiveActiveOrReleaseBridge(base, successor, db.WithContext(ctx), successorVault, nil)
		} else if workspaceMode == core.FiveScopeActive {
			a, err = core.NewSITFiveReleaseApp(base, successor, db.WithContext(ctx), successorVault, core.FiveReleaseActive, nil)
		} else {
			a, err = core.NewSITFiveWorkspaceApp(base, successor, db.WithContext(ctx), successorVault, workspaceMode, nil)
		}
	case core.FiveReleaseBridge, core.FiveReleaseActive, core.FiveReleaseRestore, core.FiveReleaseCompatibleRestore, core.FiveReleasePreviousRestore, core.ANFReviewBridge, core.ANFReviewActive:
		if workspaceMode != core.FiveReleaseBridge && workspaceMode != core.ANFReviewBridge {
			if err := bee.switchFiveScopes(ctx, base, successor, db, vault); err != nil {
				return err
			}
		}
		if workspaceMode == core.FiveReleaseActive && bee.workspaceActivation == "" {
			a, workspaceMode, err = core.NewSITFiveReleaseActiveOrBridge(base, successor, db.WithContext(ctx), vault, nil)
		} else {
			a, err = core.NewSITFiveReleaseApp(base, successor, db.WithContext(ctx), vault, workspaceMode, nil)
		}
	case core.HCOClosureBridge, core.HCOClosureActive, core.HCOClosureRestore, core.HCOClosureCompatibleRestore:
		if workspaceMode != core.HCOClosureBridge {
			if err := bee.switchFiveScopes(ctx, base, successor, db, vault); err != nil {
				return err
			}
		}
		a, err = core.NewSITHCOClosureApp(base, db.WithContext(ctx), vault, workspaceMode, nil)
		if err != nil {
			return startupFailure(core.HCOClosureStartupCode(err))
		}
	default:
		a, err = core.NewApp(c, db.WithContext(ctx), vault, nil)
	}
	if err != nil {
		logs.emit(logging.Error, logging.StartupFailed, "")
		return startupFailure("APPLICATION_CONFIGURATION_INVALID")
	}
	if workspaceMode == workspacePortableBridge {
		if err := bee.stagePortableToolkits(ctx, base, successor, db, vault, successorVault); err != nil {
			return err
		}
	}
	a.OnCredentialCleanupFailure = func(requestID string) {
		logs.emit(logging.Error, logging.OperationFailed, requestID)
	}
	a.OnLoginDiagnostic = logs.emitLogin
	a.OnMaintenanceFailure = func(failure core.MaintenanceFailure) {
		logs.emitMaintenance(logging.MaintenanceDetail{
			Operation:  failure.Operation,
			StorageKey: failure.StorageKey,
			ErrorCode:  failure.ErrorCode(),
			Failures:   failure.Failures,
			Recovered:  failure.Recovered,
		})
	}
	localUploads := c.EnableLocal && c.Mode != "production"
	if a.HasAntaImageMaintenance() {
		go func() {
			ticker := time.NewTicker(time.Minute)
			defer ticker.Stop()
			for {
				sweep, cancel := context.WithTimeout(ctx, 30*time.Second)
				err := a.MaintainAntaImages(sweep)
				cancel()
				if err != nil && ctx.Err() == nil {
					a.OnMaintenanceFailure(core.MaintenanceFailure{Operation: "anta.image.expire", Failures: 1, Cause: err})
				}
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		}()
	}
	if localUploads {
		if err := core.ProbeLocalUploadStorage(a.Config); err != nil {
			logs.emit(logging.Error, logging.DependencyFailed, "")
			return startupFailure("FILE_STORAGE_UNSUPPORTED")
		}
	}
	if localUploads || c.SharedNASRoot != "" {
		// Reclaim upload slots abandoned by an earlier process before serving.
		recovery, cancel := context.WithTimeout(ctx, 30*time.Second)
		recovered, recoveryErr := core.RecoverLocalUploads(recovery, a.Config, a.DB)
		cancel()
		if recoveryErr != nil {
			a.OnMaintenanceFailure(core.MaintenanceFailure{Operation: "upload.recover", Failures: 1, Recovered: recovered, Cause: recoveryErr})
		}
		go func() {
			ticker := time.NewTicker(time.Minute)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					sweep, cancel := context.WithTimeout(ctx, 30*time.Second)
					recovered, sweepErr := core.RecoverLocalUploads(sweep, a.Config, a.DB)
					cancel()
					if sweepErr != nil {
						a.OnMaintenanceFailure(core.MaintenanceFailure{Operation: "upload.recover", Failures: 1, Recovered: recovered, Cause: sweepErr})
					}
				}
			}
		}()
	}
	if err := a.ValidateTaskNotificationRuntime(); err != nil {
		return startupFailure("TASK_NOTIFICATION_CONFIGURATION_INVALID")
	}
	if err := a.ValidatePlatformValidationRuntime(); err != nil {
		return startupFailure("PLATFORM_VALIDATION_CONFIGURATION_INVALID")
	}
	if a.Config.PlatformValidation != nil {
		go func() {
			for ctx.Err() == nil {
				if err := a.RunPlatformValidationWorker(ctx); err != nil && ctx.Err() == nil {
					logs.emit(logging.Error, logging.DependencyFailed, "")
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(5 * time.Second):
				}
			}
		}()
	}
	if a.Config.TaskNotifications != nil {
		go func() {
			for ctx.Err() == nil {
				if err := a.RunTaskNotificationWorker(ctx); err != nil && ctx.Err() == nil {
					logs.emit(logging.Error, logging.DependencyFailed, "")
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(5 * time.Second):
				}
			}
		}()
	}
	if c.OperationReceipts {
		go func() {
			ticker := time.NewTicker(time.Minute)
			defer ticker.Stop()
			for {
				sweep, cancel := context.WithTimeout(ctx, 30*time.Second)
				err := a.MaintainOperationReceipts(sweep)
				cancel()
				if err != nil && ctx.Err() == nil {
					logs.emit(logging.Error, logging.DependencyFailed, "")
				}
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		}()
	}
	if a.ReviewScheduleDispatchEnabled() {
		go func() {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if err := a.DispatchReviewSchedules(ctx); err != nil && ctx.Err() == nil {
						logs.emit(logging.Error, logging.DependencyFailed, "")
					}
					// Bound lock waits to one tick. Unreconciled ownership stays fenced.
					scan, cancelScan := context.WithTimeout(ctx, time.Second)
					err := a.ReconcileReviewLeases(scan)
					cancelScan()
					if err != nil && ctx.Err() == nil {
						logs.emit(logging.Error, logging.DependencyFailed, "")
					}
				}
			}
		}()
	}
	// Continue fencing previously claimed P3 executions even when new
	// clearance execution is disabled. The reconciler itself checks scope.
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		cursor := core.ClearanceLeaseCursor{}
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				scan, cancelScan := context.WithTimeout(ctx, 30*time.Second)
				next, failures, err := a.ReconcileClearanceLeasesPage(scan, cursor)
				cancelScan()
				cursor = next
				for _, failure := range failures {
					logs.emitMaintenance(logging.MaintenanceDetail{Operation: "clearance.lease.expiry", ExecutionRef: failure.ExecutionRef, ErrorCode: failure.Code, Failures: 1})
				}
				if err != nil && ctx.Err() == nil {
					logs.emitMaintenance(logging.MaintenanceDetail{Operation: "clearance.lease.expiry", ErrorCode: "CLEARANCE_EXPIRY_SCAN_FAILED", Failures: 1})
				}
			}
		}
	}()
	if err := a.StartRuntimeObservation(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "RUNTIME_OBSERVATION_START_FAILED")
	} else {
		logs.observeHTTP = a.ObserveRuntimeHTTP
		defer func() {
			flush, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := a.StopRuntimeObservation(flush); err != nil {
				fmt.Fprintln(os.Stderr, "RUNTIME_OBSERVATION_STOP_FAILED")
			}
		}()
	}
	s := &http.Server{Addr: listen, Handler: logs.handler(a), ErrorLog: log.New(logs, "", 0), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second}
	listener, err := net.Listen("tcp", listen)
	if err != nil {
		logs.emit(logging.Error, logging.StartupFailed, "")
		return startupFailure("LISTEN_FAILED")
	}
	defer listener.Close()
	closeBAPETLS, err := serveBAPEShopsTLS(a, logs, bee, stop)
	if err != nil {
		return startupFailure("BAPE_SHOPS_TLS_STARTUP_FAILED")
	}
	defer closeBAPETLS()
	done := make(chan struct{})
	shutdownDone := make(chan struct{})
	defer func() { close(done); <-shutdownDone }()
	go func() {
		defer close(shutdownDone)
		select {
		case <-ctx.Done():
			shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if s.Shutdown(shutdown) != nil {
				_ = s.Close()
			}
		case <-done:
		}
	}()
	// Do not accept requests if the startup log could not be persisted.
	if logs.logger != nil {
		if err = logs.logger.Log(logging.Info, logging.Started, ""); err != nil {
			return loggingStartupFailure(err)
		}
	}
	if bee != nil {
		switch bee.workspaceMode {
		case workspaceBridge:
			fmt.Fprintln(os.Stdout, "WORKSPACE_ROLLOUT_BRIDGE_READY")
		case workspacePilotBridge:
			fmt.Fprintln(os.Stdout, "PILOT_WORKSPACE_BRIDGE_READY")
		case workspacePilotActive:
			fmt.Fprintln(os.Stdout, "PILOT_WORKSPACE_ACTIVE_READY")
		case workspacePortableBridge:
			fmt.Fprintln(os.Stdout, "PORTABLE_REVIEW_BRIDGE_READY")
		case workspacePortableActive:
			fmt.Fprintln(os.Stdout, "PORTABLE_REVIEW_ACTIVE_READY")
		case core.FiveScopeBridge:
			fmt.Fprintln(os.Stdout, "FIVE_SCOPE_BRIDGE_READY")
		case core.FiveScopeActive:
			fmt.Fprintln(os.Stdout, "FIVE_SCOPE_ACTIVE_READY")
		case core.FiveScopeRestore:
			fmt.Fprintln(os.Stdout, "FIVE_SCOPE_RESTORED_READY")
		case core.ANFReviewBridge, core.ANFReviewActive:
			fmt.Fprintln(os.Stdout, "ANF_REVIEW_WORKSPACE_READY", workspaceMode)
		case core.FiveReleaseBridge:
			fmt.Fprintln(os.Stdout, "FIVE_RELEASE_BRIDGE_READY")
		case core.FiveReleaseActive:
			fmt.Fprintln(os.Stdout, "FIVE_RELEASE_ACTIVE_READY")
		case core.FiveReleaseRestore:
			fmt.Fprintln(os.Stdout, "FIVE_RELEASE_RESTORED_READY")
		case core.FiveReleaseCompatibleRestore:
			fmt.Fprintln(os.Stdout, "FIVE_RELEASE_COMPATIBLE_RESTORED_READY")
		case core.FiveReleasePreviousRestore:
			fmt.Fprintln(os.Stdout, "FIVE_RELEASE_PREVIOUS_RESTORED_READY")
		case core.HCOClosureBridge:
			fmt.Fprintln(os.Stdout, "HCO_REVIEW_BRIDGE_READY")
		case core.HCOClosureActive:
			fmt.Fprintln(os.Stdout, "HCO_REVIEW_ACTIVE_READY")
		case core.HCOClosureRestore:
			fmt.Fprintln(os.Stdout, "HCO_REVIEW_RESTORED_READY")
		case core.HCOClosureCompatibleRestore:
			fmt.Fprintln(os.Stdout, "HCO_REVIEW_COMPATIBLE_RESTORED_READY")
		}
	}
	err = s.Serve(listener)
	if err != nil && err != http.ErrServerClosed {
		logs.emit(logging.Error, logging.OperationFailed, "")
		return errors.New("SERVICE_FAILED")
	}
	if err == http.ErrServerClosed {
		<-shutdownDone
	}
	logs.emit(logging.Info, logging.Stopped, "")
	if logs.unavailable.Load() {
		return errors.New("APPLICATION_LOGGING_FAILED")
	}
	return nil
}
