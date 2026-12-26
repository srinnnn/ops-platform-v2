package core

import (
	"errors"
	"strings"
	"unicode"
)

const pairedDailyWorkspaceApp = "p1-paired-daily-report"
const maxWorkspaceScopes = 64

// These identifiers remain part of the historical HA profiles. Verifying a
// previous profile must not make its report handlers callable again.
func retiredReportApplication(id string) bool {
	// Historical daily reports may still have rows after their deployment
	// registration is removed. Keep that namespace closed on every read path.
	id = strings.ToLower(id)
	return strings.HasPrefix(id, "p1-") && strings.HasSuffix(id, "-daily-report")
}

// TaskWorkspaceScope binds one independent verifier to one brand, module and app.
// Report is fixed for a P1 scope that participates in Core report task bindings.
type TaskWorkspaceScope struct {
	ModuleID      string `json:"module_id"`
	ApplicationID string `json:"application_id"`
	BrandID       string `json:"brand_id"`
	VerifierRef   string `json:"verifier_ref"`
	Report        string `json:"report,omitempty"`
	Generic       bool   `json:"generic,omitempty"`
}

type taskWorkspaceScopeKey struct {
	module, application, brand string
}

func (s TaskWorkspaceScope) scopeKey() taskWorkspaceScopeKey {
	return taskWorkspaceScopeKey{s.ModuleID, s.ApplicationID, s.BrandID}
}

type taskWorkspaceGrant struct {
	registration *reviewPilotGrant
	verifier     string
	report       string
	generic      bool
}

var legacyWorkspaceScope = taskWorkspaceScopeKey{"P4", reviewProfiles["legacy"].ApplicationID, reviewProfiles["legacy"].BrandID}

func (c *SharedWorkloadConfig) WorkspaceEnabled() bool {
	return c != nil && (c.WorkspaceVerifierRef != "" || len(c.WorkspaceScopes) != 0)
}

func (c *SharedWorkloadConfig) validateWorkspaceScopes(reviewPilots map[ReviewPilotScope]bool) error {
	coupon := c.CouponCollection
	if coupon != nil && (!validID(coupon.BrandID) || !validID(coupon.ApplicationID) ||
		coupon.BrandID == "UNVERIFIED" || coupon.ApplicationID == "UNVERIFIED" ||
		coupon.ApplicationID == reviewProfiles["legacy"].ApplicationID || additionalReviewApplication(coupon.ApplicationID)) {
		return errors.New("INVALID_COUPON_COLLECTION_SCOPE")
	}
	if len(c.WorkspaceScopes) == 0 {
		if coupon != nil {
			return errors.New("COUPON_COLLECTION_WORKSPACE_REQUIRED")
		}
		return nil
	}
	invalid := errors.New("INVALID_TASK_WORKSPACE_SCOPE")
	if c.VerifierRef == "" || len(c.WorkspaceScopes) > maxWorkspaceScopes {
		return invalid
	}
	seenScopes := map[taskWorkspaceScopeKey]bool{legacyWorkspaceScope: true}
	var couponMatched bool
	seenRefs := map[string]bool{c.VerifierRef: true, c.SigningKeyRef: true, c.WorkspaceVerifierRef: true}
	for _, scope := range c.WorkspaceScopes {
		key := scope.scopeKey()
		ref := scope.VerifierRef
		if !validID(scope.BrandID) || !validID(scope.ApplicationID) || seenScopes[key] || seenRefs[ref] ||
			!beeSecretReference.MatchString(ref) || strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") {
			return invalid
		}
		switch {
		case scope.Generic:
			if !scope.validGenericWorkspace() {
				return invalid
			}
		case scope.ModuleID == "P4":
			pair := ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
			devicePilot := reviewPilots[pair]
			couponCollection := coupon != nil && *coupon == pair
			couponMatched = couponMatched || couponCollection
			collectionApp := scope.ApplicationID == reviewProfiles["document"].ApplicationID || scope.ApplicationID == reviewProfiles["workbook"].ApplicationID
			if scope.Report != "" || (!devicePilot && !collectionApp && !couponCollection) {
				return invalid
			}
		case scope.ModuleID == "P1":
			if !scope.validP1Workspace() {
				return invalid
			}
		default:
			return invalid
		}
		seenScopes[key] = true
		seenRefs[ref] = true
	}
	if coupon != nil && !couponMatched {
		return errors.New("COUPON_COLLECTION_WORKSPACE_REQUIRED")
	}
	return nil
}

func (s TaskWorkspaceScope) validGenericWorkspace() bool {
	if s.BrandID == "UNVERIFIED" || s.ApplicationID == "UNVERIFIED" ||
		s.ApplicationID == reviewProfiles["legacy"].ApplicationID || retiredReportApplication(s.ApplicationID) {
		return false
	}
	switch s.ModuleID {
	case "P1":
		return s.validReport()
	case "P3", "P4":
		return s.Report == ""
	default:
		return false
	}
}

func (s TaskWorkspaceScope) validReport() bool {
	return len(s.Report) <= 200 && strings.TrimSpace(s.Report) == s.Report && strings.IndexFunc(s.Report, unicode.IsControl) < 0
}

// Validate the exact prior scope for configuration digests and recovery only.
// Runtime grants and service credentials are checked independently.
func (s TaskWorkspaceScope) validP1Workspace() bool {
	switch s.ApplicationID {
	case legacyDailyApp:
		return s.BrandID == reviewProfiles["legacy"].BrandID && s.validReport()
	case pairedDailyWorkspaceApp:
		return (s.BrandID == reviewProfiles["primary"].BrandID || s.BrandID == reviewProfiles["partner"].BrandID) && s.Report == ""
	default:
		return false
	}
}

func loadWorkspaceGrants(c *SharedWorkloadConfig, vault SecretStore, archiveFingerprint string) (map[taskWorkspaceScopeKey]taskWorkspaceGrant, error) {
	grants := make(map[taskWorkspaceScopeKey]taskWorkspaceGrant, len(c.WorkspaceScopes)+1)
	legacyVerifier, err := loadWorkspaceVerifier(c, vault, archiveFingerprint)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{archiveFingerprint: true}
	if legacyVerifier != "" {
		if _, ok := reviewProfiles["legacy"]; !ok {
			return nil, errors.New("TASK_WORKSPACE_VERIFIER_UNAVAILABLE")
		}
		grants[legacyWorkspaceScope] = taskWorkspaceGrant{verifier: legacyVerifier}
		seen[legacyVerifier] = true
	}
	for _, scope := range c.WorkspaceScopes {
		verifier, err := vault.Get(scope.VerifierRef)
		if err != nil || !validSHA256(verifier) || seen[verifier] {
			return nil, errors.New("TASK_WORKSPACE_VERIFIER_UNAVAILABLE")
		}
		grants[scope.scopeKey()] = taskWorkspaceGrant{verifier: verifier, report: scope.Report, generic: scope.Generic}
		seen[verifier] = true
	}
	// Bind a private snapshot to the verified grant, never to a request or a task.
	for _, entry := range c.ReviewRegistrations {
		key := taskWorkspaceScopeKey{"P4", entry.ApplicationID, entry.BrandID}
		grant, ok := grants[key]
		if !ok || grant.registration != nil || grant.report != "" {
			return nil, errors.New("INVALID_REVIEW_REGISTRATION")
		}
		entry.Operations = append([]string(nil), entry.Operations...)
		workspace, valid := c.reviewWorkspace(entry.ReviewPilotScope)
		if !valid {
			return nil, errors.New("INVALID_REVIEW_REGISTRATION")
		}
		grant.registration = &reviewPilotGrant{entry, workspace, c.ServiceID, c.VerifierRef, c.SigningKeyRef}
		grants[key] = grant
	}
	return grants, nil
}
