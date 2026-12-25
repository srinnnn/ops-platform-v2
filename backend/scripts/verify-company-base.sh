#!/usr/bin/env bash
# Company split-repository candidate. Requires Go selected by Jenkins.
set -euo pipefail
cd "$(dirname "$0")/.."
export GOTOOLCHAIN=local GOWORK=off GOENV=off CGO_ENABLED=0
export GOFLAGS='' GOEXPERIMENT=''
export GOPROXY=https://goproxy.cn GOSUMDB=sum.golang.org
export GOPRIVATE=none GONOPROXY=none GONOSUMDB=none GOINSECURE=none
go mod download
go mod verify
# Do not count a successful empty -run selection as verification. In particular,
# both company-specific entrypoints and the shared Core isolation must exist.
core_tests=$(go test -mod=readonly -tags=baseplatform -list '^Test' ./internal/core)
cmd_tests=$(go test -mod=readonly -tags=baseplatform -list '^Test' ./cmd/core)
base_tests='^Test(AuthorizedNoExport|ReviewRecovery|ReviewStart|RegisteredP4|ReviewSourceSITRealReceiptAndMissingHistory|ScheduledCollectionRealSourceApprovalAndReplay|ScheduledCollectionSyntheticSourceRequiresExplicitProtocol|ScheduledCollectionUnknownSourceFieldsCannotIssueCredentials|ReviewAcceptanceSourceReceiptProjectionAndFreeze|OIDC|UAC|NineSyntheticRegisteredAdministratorsAndNoAutoRegistration|SuperadminUACEnrollmentThroughLogin|EmployeeLoginWithOperationReceipts|EmployeeDevice|Management|BrandMaster|BrandMigration|BrandConfirmation|GrantValidity|EmployeeFeedback|Feedback|AdminFeedbackStatus|Files|FileUpload|Upload|Recover|OperationReceipt|Receipt|Auditing|AuditDashboard|AuditRead|BaseDelivery|BaseHistoricalReview|ReleasedPreparation|ReleasedReview|OwnerReviewCollection|TaskNotification|PlatformDictionary|PlatformExecution|PlatformValidation|PlatformTaskScheduledFor|ExecutionTiming|AdminRuntimeStatus|WorkbenchTaskEntry|WorkflowTemplate|WorkflowPreset|LocalLoopbackHealthIdentityAndBrandScope|LocalLoopbackFileHashDownloadAndRevocation|Bootstrap)'
required_core_tests=(
  TestAuthorizedNoExportNeedsServiceProofAndReleasesOnlyOriginalLease
  TestReviewRecoveryCancel
  TestReviewStartIndependentDeviceLogout
  TestReviewStartResumeBeforeClaim
  TestReviewStartDetail
  TestReviewSourceSITRealReceiptAndMissingHistory
  TestScheduledCollectionRealSourceApprovalAndReplay
  TestScheduledCollectionSyntheticSourceRequiresExplicitProtocol
  TestScheduledCollectionUnknownSourceFieldsCannotIssueCredentials
  TestReviewAcceptanceSourceReceiptProjectionAndFreeze
  TestReleasedPreparationRequiresBothStoredStates
  TestReleasedPreparationDraftCanBindButCannotDispatchOrSchedule
  TestOwnerReviewCollectionDraftHiddenFromEmployeeAndAdmin
  TestTaskNotificationSelfDirectoryAndScope
  TestTaskNotificationEmployeesRequireSuperadminAndUniqueIdentity
  TestTaskNotificationSuperadminRecipientRecheckedAtSend
  TestPlatformValidationSQLiteFixtureSurvivesConnectionDiscard
  TestWorkflowPresetUpgradeAndUnknownRead
  TestWorkflowPresetMigrationPreservesOldModelInserts
  TestEmployeeDeviceWorkflowPresetUpgradeRetainsConnectionAndHistory
  TestPlatformDictionaryFrozenEvidenceCompleteness
  TestPlatformDictionaryRejectsFalseClaimsAndBindings
  TestPlatformDictionaryVersionsAndPinnedBytes
  TestPlatformDictionaryHTTPContract
  TestNineSyntheticRegisteredAdministratorsAndNoAutoRegistration
  TestGrantValidityIntervalsAndUnknownHistorical
  TestBrandConfirmationRequiresExplicitAdminReapproval
  TestEmployeeFeedbackWorkflow
  TestFeedbackOwnerScopeRedaction
  TestAdminFeedbackStatusFilterBeforePagination
  TestBaseDeliveryTwoCoreReplicasRequireSharedStorageWithoutWorkerIdentity
  TestBaseDeliveryRejectsCompanyBusinessRelays
  TestBaseDeliveryRejectsAuthorizedCompanyBusinessWrites
  TestBaseDeliveryNeverStartsReviewDispatch
  TestBaseHistoricalReviewReadRetainsExistingAuthorization
  TestBaseHistoricalReviewConfigFailsClosed
  TestBaseHistoricalReviewMissingSchemaDoesNotReplaceHAContract
  TestPlatformExecutionReadAndAggregate
  TestPlatformValidationReceiptHTTPAndConfirmation
  TestPlatformValidationWaitSeenRevisionRemainsValidAfterRenewals
  TestPlatformValidationDisabledConfigHistoricalGETAndACK
  TestPlatformTaskScheduledForAllEmployeeViews
  TestPlatformExecutionStatusFilterPaginatesAuthorizedRows
  TestExecutionTimingDistinguishesUnavailableSource
  TestAdminRuntimeStatusReadsPoolAndReportsUnconnectedMetrics
  TestAdminRuntimeStatusRejectsUnauthorizedReadersAndInvalidDates
  TestAdminRuntimeStatusRefusesSnapshotIfDatabaseProbeFails
  TestWorkbenchTaskEntryDoesNotEnableHistoricalEnrollment
  TestWorkflowTemplatesPermissionsAndLifecycle
  TestFilesCrossBrandAndDownloadPermissionRevocation
  TestOperationReceiptUnknownPersistence
  TestReceiptSharedUploadSlotExhaustionLeavesEmployeeGateFree
  TestAuditingRejectsForgeryCrossModuleAndSensitiveText
  TestSuperadminUACEnrollmentThroughLogin
  TestEmployeeDeviceOrdinaryOwnerReceiptRedeemHeartbeatAndLostResponse
  TestEmployeeDeviceApprovalRejectsUnboundInactiveAndForgedOwner
  TestEmployeeDevicePKCEAndChallengeUniqueness
  TestEmployeeDeviceBearerCannotEnterBusinessOrAnotherResource
  TestEmployeeDeviceExpiryLogoutRevocationGenerationAndBindingChecks
  TestEmployeeDeviceMigrationAndFeatureOffCompatibility
  TestEmployeeDeviceConcurrentRedemption
  TestEmployeeDeviceConfigAndApprovalReceiptGuards
  TestEmployeeDeviceFeatureOffNineteenLedgerAndTwentyLedgerUpgrade
)
for name in "${required_core_tests[@]}"; do
  if ! grep -Fxq "$name" <<< "$core_tests"; then
    echo "CORE_BASE_REQUIRED_TEST_MISSING: $name" >&2
    exit 1
  fi
  if [[ ! $name =~ $base_tests ]]; then
    echo "CORE_BASE_REQUIRED_TEST_NOT_SELECTED: $name" >&2
    exit 1
  fi
done
for name in TestBaseDeliveryRejectsBusinessCommands TestBaseDeliveryRejectsAutomaticReleaseMutations TestBaseDeliveryStoreTLSNeverStarts; do
  if ! grep -Fxq "$name" <<< "$cmd_tests"; then
    echo "CORE_BASE_REQUIRED_TEST_MISSING: $name" >&2
    exit 1
  fi
  if [[ ! $name =~ $base_tests ]]; then
    echo "CORE_BASE_REQUIRED_TEST_NOT_SELECTED: $name" >&2
    exit 1
  fi
done
go test -mod=readonly -tags=baseplatform -count=1 -timeout=10m -run "$base_tests" ./...
# The public source intentionally has no company deployment profile. When the
# controlled checkout supplies it, test that exact profile before packaging it.
if [[ -f config/bee-sit.json ]]; then
  go test -mod=readonly -tags=baseplatform -count=1 -timeout=3m -run '^TestBEE(Bundled|OriginIsOptIn)' ./internal/core
else
  echo 'Company profile tests: NOT_RUN (no controlled profile in this source checkout)'
fi
go vet -mod=readonly -tags=baseplatform ./...
python3 -m unittest discover -s scripts -p test_base_config.py
python3 -B scripts/test_bee_host_pipeline.py
