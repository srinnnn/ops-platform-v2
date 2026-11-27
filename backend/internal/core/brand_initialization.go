package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/srinnnn/ops-core/data"
	"gorm.io/gorm"
)

const brandInitializationTask = "CORE_BRAND_MASTER_INITIALIZATION_V1"
const brandInitializationScope = "brands:initialize"

func brandInitializationPrincipal() Principal {
	return Principal{Kind: "service", Subject: brandInitializationTask}
}

type brandCandidate struct {
	Name               string   `json:"display_name"`
	OfficialName       *string  `json:"official_name"`
	Aliases            []string `json:"aliases"`
	VerificationStatus string   `json:"verification_status"`
}

type brandCombination struct {
	Alias        string   `json:"alias"`
	SourceKind   string   `json:"source_kind"`
	RelatedNames []string `json:"related_display_names"`
}

type brandCandidateSet struct {
	Brands       []brandCandidate   `json:"brands"`
	Combinations []brandCombination `json:"alias_relationships"`
}

func loadBrandInitializationCandidates() (brandCandidateSet, error) {
	invalid := fail("BRAND_INITIALIZATION_CANDIDATES_INVALID", 422)
	schemaJSON, err := jsonschema.UnmarshalJSON(strings.NewReader(data.BrandMasterCandidatesV1Schema))
	if err != nil {
		return brandCandidateSet{}, invalid
	}
	const location = "https://ops.invalid/brand-master-candidates-v1.schema.json"
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource(location, schemaJSON); err != nil {
		return brandCandidateSet{}, invalid
	}
	schema, err := compiler.Compile(location)
	if err != nil || !strictReceiptJSON([]byte(data.BrandMasterCandidatesV1)) {
		return brandCandidateSet{}, invalid
	}
	document, err := jsonschema.UnmarshalJSON(strings.NewReader(data.BrandMasterCandidatesV1))
	if err != nil || schema.Validate(document) != nil {
		return brandCandidateSet{}, invalid
	}
	var candidates brandCandidateSet
	if err := json.Unmarshal([]byte(data.BrandMasterCandidatesV1), &candidates); err != nil {
		return brandCandidateSet{}, invalid
	}
	for _, combination := range candidates.Combinations {
		names := make([]string, 0, len(combination.RelatedNames))
		for _, name := range combination.RelatedNames {
			names = append(names, brandKey(name))
		}
		if !slices.Equal(combinationMembers(brandKey(combination.Alias)), names) {
			return brandCandidateSet{}, invalid
		}
	}
	return candidates, nil
}

type BrandInitializationItem struct {
	Candidate   string `json:"candidate"`
	Disposition string `json:"disposition"`
	Conflict    string `json:"conflict,omitempty"`
	Before      *Brand `json:"before,omitempty"`
	After       *Brand `json:"after,omitempty"`
}

type BrandInitializationReport struct {
	TaskID              string                    `json:"task_id"`
	OperatorEmployeeID  string                    `json:"operator_employee_id,omitempty"`
	DatabaseFingerprint string                    `json:"database_fingerprint"`
	CandidateDigest     string                    `json:"candidate_digest"`
	Outcome             string                    `json:"outcome"`
	BeforeBrandCount    int                       `json:"before_brand_count"`
	ProjectedBrandCount int                       `json:"projected_brand_count"`
	Items               []BrandInitializationItem `json:"items"`
	Combinations        []brandCombination        `json:"alias_relationships"`
}

// OpenBrandInitializationDB preserves the configured target while preventing
// SQLite from creating a new file or writing during a preview.
func OpenBrandInitializationDB(config Config, vault SecretStore, dryRun bool) (*gorm.DB, error) {
	if config.DatabaseDriver == "sqlite" {
		if config.Mode != "test" || validateLocalSQLiteFile(config.DatabaseDSN, "rw") != nil {
			return nil, fail("BRAND_INITIALIZATION_EXISTING_SQLITE_FILE_REQUIRED", 422)
		}
		if dryRun {
			path, _, _ := strings.Cut(config.DatabaseDSN, "?")
			config.DatabaseDSN = path + "?mode=ro"
		}
	}
	return OpenDB(config, vault)
}

// InitializeBrandMaster uses the host's operator identity, mapped by the
// deployment's trusted Core configuration to an existing employee.
func (a *App) InitializeBrandMaster(execute bool, expectedDatabase string) (BrandInitializationReport, error) {
	identity, err := UACRegistrationOperator()
	if err != nil {
		return BrandInitializationReport{}, err
	}
	return a.initializeBrandMaster(identity, execute, expectedDatabase)
}

func (a *App) initializeBrandMaster(identity string, execute bool, expectedDatabase string) (BrandInitializationReport, error) {
	employeeID := a.Config.BrandMasterOperators[identity]
	if !validID(employeeID) {
		return BrandInitializationReport{}, fail("BRAND_INITIALIZATION_OPERATOR_DENIED", 403)
	}
	fingerprint, err := DatabaseFingerprint(a.Config)
	if err != nil || (execute && expectedDatabase == "") || (expectedDatabase != "" && fingerprint != expectedDatabase) {
		return BrandInitializationReport{}, fail("BRAND_INITIALIZATION_DATABASE_MISMATCH", 422)
	}
	candidates, err := loadBrandInitializationCandidates()
	if err != nil {
		return BrandInitializationReport{}, err
	}
	report := BrandInitializationReport{TaskID: brandInitializationTask, OperatorEmployeeID: employeeID,
		DatabaseFingerprint: fingerprint, CandidateDigest: digest(candidates), Combinations: candidates.Combinations,
		Outcome: "NOT_APPLIED"}
	if err := validateBrandMasterSchema(a.DB); err != nil {
		return report, err
	}
	actor := Principal{Kind: "employee", Subject: employeeID, EmployeeID: employeeID}

	run := func(tx *gorm.DB) error {
		ledger := tx
		if execute {
			ledger = lock(tx)
		}
		var schema SchemaMigration
		if err := ledger.First(&schema, "version = ?", CurrentSchemaVersion).Error; err != nil {
			return err
		}
		if a.Config.HA != nil {
			var enrolled HAContract
			if err := tx.First(&enrolled, "id = ?", "core").Error; err != nil {
				return err
			}
			if a.haConfigDigest == "" || enrolled.ConfigDigest != a.haConfigDigest {
				return fail("HA_CONTRACT_MISMATCH", 503)
			}
		}
		adminRead := tx
		if execute {
			adminRead = lock(tx)
		}
		if err := requireAdmin(adminRead, actor); err != nil {
			return err
		}

		replayed, err := brandInitializationApplied(tx, report.CandidateDigest)
		if err != nil {
			return err
		}

		hasChanges, err := planBrandInitialization(tx, candidates.Brands, execute, replayed, &report)
		if err != nil || !execute || !hasChanges {
			return err
		}
		return commitBrandInitialization(tx, actor, report)
	}
	if !execute {
		options := &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true}
		if a.DB.Dialector.Name() == "sqlite" {
			options = &sql.TxOptions{ReadOnly: true}
		}
		err = a.DB.Transaction(run, options)
	} else {
		err = coreTransaction(a.DB, run)
	}
	if err != nil {
		var api *APIError
		if errors.As(err, &api) && api.Outcome == "UNKNOWN" {
			report.Outcome = "UNKNOWN"
		}
		return report, err
	}
	report.Outcome = "PREVIEW"
	if execute {
		report.Outcome = "COMMITTED"
		for i := range report.Items {
			switch report.Items[i].Disposition {
			case "CREATE":
				report.Items[i].Disposition = "CREATED"
			case "UPDATE":
				report.Items[i].Disposition = "UPDATED"
			}
		}
	}
	return report, nil
}

func brandInitializationApplied(tx *gorm.DB, candidateDigest string) (bool, error) {
	batch := brandInitializationPrincipal()
	key := digest([]any{batch.Kind, batch.Subject, brandInitializationScope, brandInitializationTask})
	var receipt IdempotencyRecord
	err := tx.First(&receipt, "key_hash = ?", key).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if receipt.RequestHash != digest(candidateDigest) || receipt.Response != "true" {
		return false, fail("BRAND_INITIALIZATION_RECEIPT_MISMATCH", 409)
	}
	return true, nil
}

func commitBrandInitialization(tx *gorm.DB, actor Principal, report BrandInitializationReport) error {
	_, err := idem(tx, brandInitializationPrincipal(), brandInitializationTask, brandInitializationScope, report.CandidateDigest, func() (any, error) {
		for _, item := range report.Items {
			switch item.Disposition {
			case "CREATE", "UPDATE":
				if err := applyBrandInitializationItem(tx, actor, item); err != nil {
					return nil, err
				}
			}
		}
		return true, nil
	})
	return err
}

// initializeSITReleaseBrands runs inside the source renewal transaction after
// it has verified the target contract and locked the current schema.
func initializeSITReleaseBrands(tx *gorm.DB, approverID string, renewed bool) error {
	if !firstAdminEmployeeID.MatchString(approverID) {
		return fail("SIT_BRAND_INITIALIZATION_APPROVER_INVALID", 422)
	}
	candidates, err := loadBrandInitializationCandidates()
	if err != nil {
		return err
	}
	report := BrandInitializationReport{TaskID: brandInitializationTask, CandidateDigest: digest(candidates)}
	applied, err := brandInitializationApplied(tx, report.CandidateDigest)
	if err != nil || applied {
		return err
	}
	if renewed {
		return fail("SIT_BRAND_INITIALIZATION_RECEIPT_MISSING", 409)
	}
	approver := Principal{Kind: "employee", EmployeeID: approverID}
	if err := requireAdmin(lock(tx), approver); err != nil {
		return err
	}
	if _, err := planBrandInitialization(tx, candidates.Brands, true, false, &report); err != nil {
		return err
	}
	actor := Principal{Kind: "service", Subject: "bee-sit-release"}
	if err := commitBrandInitialization(tx, actor, report); err != nil {
		return err
	}
	return audit(tx, actor, "deployment.brand.initialize", "", "", "success", map[string]any{
		"task_id": brandInitializationTask, "approved_by_employee_id": approverID,
		"candidate_digest": report.CandidateDigest, "candidate_count": len(report.Items),
	})
}

func plannedBrandID(name string) string {
	return digest([]string{brandInitializationTask, brandKey(name)})[:32]
}

func planBrandInitialization(tx *gorm.DB, candidates []brandCandidate, execute, replayed bool, report *BrandInitializationReport) (bool, error) {
	readBrands := tx
	if execute {
		readBrands = lock(tx)
	}
	var brands []Brand
	if err := readBrands.Order("id").Find(&brands).Error; err != nil {
		return false, err
	}
	report.BeforeBrandCount = len(brands)
	report.ProjectedBrandCount = len(brands)
	byName := make(map[string][]Brand, len(brands))
	byID := make(map[string]Brand, len(brands))
	// Cross-check the persisted claims against the actual stored names.
	// A stale claim must never transfer a historical name to another brand.
	owners := map[string]map[string]bool{}
	addOwner := func(key, owner string) {
		if owners[key] == nil {
			owners[key] = map[string]bool{}
		}
		owners[key][owner] = true
	}
	for _, brand := range brands {
		byName[brandKey(brand.Name)] = append(byName[brandKey(brand.Name)], brand)
		byID[brand.ID] = brand
		addOwner(digest(brandKey(brand.Name)), brand.ID)
		if brand.OfficialName != nil {
			addOwner(digest(brandKey(*brand.OfficialName)), brand.ID)
		}
		for _, alias := range brand.Aliases {
			owner := brand.ID
			k := brandKey(alias)
			if contains(combinationMembers(k), brandKey(brand.Name)) {
				owner = "combination:" + digest(k)
			}
			addOwner(digest(k), owner)
		}
	}
	var reservations []BrandSearchClaim
	if err := tx.Find(&reservations).Error; err != nil {
		return false, err
	}
	reserved := make(map[string]string, len(reservations))
	usedIDs := make(map[string]bool)
	for _, claim := range reservations {
		reserved[claim.Key] = claim.Owner
		usedIDs[claim.Owner] = true
		addOwner(claim.Key, claim.Owner)
	}
	// A candidate's new ID cannot revive rows left behind by a missing brand.
	newIDs := []string{}
	for _, candidate := range candidates {
		if len(byName[brandKey(candidate.Name)]) == 0 {
			newIDs = append(newIDs, plannedBrandID(candidate.Name))
		}
	}
	if len(newIDs) > 0 {
		for _, reference := range []struct {
			model  any
			column string
		}{
			{&BrandMembership{}, "brand_id"},
			{&ModuleMembership{}, "brand_id"},
			{&BrandApplication{}, "brand_id"},
			{&Grant{}, "brand_id"},
			{&AuditEvent{}, "brand_id"},
			{&FileRecord{}, "brand_id"},
			{&Execution{}, "brand_id"},
			{&WarehouseOperation{}, "brand_id"},
			{&OperationReceipt{}, "result_brand_id"},
		} {
			var ids []string
			if err := tx.Model(reference.model).Distinct().Where(reference.column+" IN ?", newIDs).Pluck(reference.column, &ids).Error; err != nil {
				return false, err
			}
			for _, id := range ids {
				usedIDs[id] = true
			}
		}
	}
	changes, conflicts := false, false
	for _, candidate := range candidates {
		item := BrandInitializationItem{Candidate: candidate.Name}
		matches := byName[brandKey(candidate.Name)]
		id := plannedBrandID(candidate.Name)
		occupied, occupiedByOther := byID[id]
		switch {
		case len(matches) > 1:
			item.Conflict = "BRAND_NAME_CONFLICT"
		case (occupiedByOther && brandKey(occupied.Name) != brandKey(candidate.Name)) || (len(matches) == 0 && usedIDs[id]):
			item.Conflict = "BRAND_ID_CONFLICT"
		default:
			var existing *Brand
			if len(matches) == 1 {
				existing = &matches[0]
			}
			item.Before = existing
			item.After, item.Disposition, item.Conflict = planBrandCandidate(candidate, id, existing)
		}
		if item.Conflict == "" {
			wanted, err := brandClaims(*item.After)
			if err != nil {
				item.Conflict = "BRAND_INVALID_MASTER_DATA"
			}
			for claim, owner := range wanted {
				if len(owners[claim]) > 1 || (len(owners[claim]) == 1 && !owners[claim][owner]) {
					item.Conflict = "BRAND_NAME_CONFLICT"
				}
				if reserved[claim] == "" && item.Disposition == "UNCHANGED" && item.Conflict == "" {
					item.Conflict = "BRAND_HISTORICAL_CLAIM_MISSING"
				}
				addOwner(claim, owner)
			}
		}
		if item.Conflict == "" && item.Before != nil && item.Before.Status == "INACTIVE" {
			row := item.Before
			var members int64
			if err := tx.Model(&BrandMembership{}).Where("brand_id = ? AND epoch = ? AND active = ?", row.ID, row.Epoch, true).Count(&members).Error; err != nil {
				return false, err
			}
			if members > 0 {
				item.Conflict = "BRAND_ACTIVATION_WOULD_RESTORE_MEMBERSHIP"
			}
		}
		if item.Conflict == "" && replayed && item.Disposition != "UNCHANGED" {
			item.Conflict = "BRAND_INITIALIZATION_ALREADY_APPLIED"
		}
		if item.Conflict != "" {
			item.Disposition = "CONFLICT"
			conflicts = true
		} else if item.Disposition != "UNCHANGED" {
			changes = true
			if item.Disposition == "CREATE" {
				report.ProjectedBrandCount++
			}
		}
		report.Items = append(report.Items, item)
	}
	if conflicts {
		return false, fail("BRAND_INITIALIZATION_CONFLICT", 409)
	}
	return changes, nil
}

func planBrandCandidate(candidate brandCandidate, id string, existing *Brand) (*Brand, string, string) {
	if existing == nil {
		return &Brand{ID: id, Name: candidate.Name, Status: "ACTIVE", Epoch: 1, Revision: 1,
			OfficialName: candidate.OfficialName, Aliases: candidate.Aliases, VerificationStatus: candidate.VerificationStatus}, "CREATE", ""
	}
	row := *existing
	if !validID(row.ID) || row.Epoch < 1 || row.Revision < 1 || (row.Status != "ACTIVE" && row.Status != "INACTIVE") ||
		(row.VerificationStatus != "VERIFIED" && row.VerificationStatus != "PENDING") {
		return nil, "", "BRAND_HISTORICAL_STATE_UNKNOWN"
	}
	if candidate.OfficialName != nil && row.OfficialName != nil && brandKey(*candidate.OfficialName) != brandKey(*row.OfficialName) {
		return nil, "", "BRAND_OFFICIAL_NAME_CONFLICT"
	}
	row.Aliases = slices.Clone(existing.Aliases)
	for _, alias := range candidate.Aliases {
		if !slices.ContainsFunc(row.Aliases, func(stored string) bool { return brandKey(stored) == brandKey(alias) }) {
			row.Aliases = append(row.Aliases, alias)
		}
	}
	if row.OfficialName == nil {
		row.OfficialName = candidate.OfficialName
	}
	row.Status = "ACTIVE"
	row.VerificationStatus = candidate.VerificationStatus
	if row.Status == existing.Status && row.VerificationStatus == existing.VerificationStatus &&
		row.OfficialName == existing.OfficialName && slices.Equal(row.Aliases, existing.Aliases) {
		return &row, "UNCHANGED", ""
	}
	row.Revision++
	return &row, "UPDATE", ""
}

func applyBrandInitializationItem(tx *gorm.DB, actor Principal, item BrandInitializationItem) error {
	row := *item.After
	if err := reserveBrandClaims(tx, row); err != nil {
		return err
	}
	action := "BRAND_UPDATED"
	if item.Before == nil {
		action = "BRAND_CREATED"
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
	} else if err := saveRevision(tx, &row); err != nil {
		return err
	}
	return audit(tx, actor, action, row.ID, "", "success", map[string]any{
		"task_id": brandInitializationTask, "before": item.Before, "after": row, "revision": row.Revision,
	})
}
