package core

import (
	"errors"
	"strings"
	"unicode"
)

const anfHcoDailyWorkspaceApp = "p1-anf-hco-daily-report"

// These identifiers remain part of the historical HA profiles. Verifying a
// previous profile must not make its report handlers callable again.
func retiredReportApplication(id string) bool {
	return strings.EqualFold(id, anfHcoDailyWorkspaceApp) || strings.EqualFold(id, bioreDailyApp)
}

// TaskWorkspaceScope binds one independent verifier to one brand, module and app.
// Report is fixed for a P1 scope that participates in Core report task bindings.
type TaskWorkspaceScope struct {
	ModuleID      string `json:"module_id"`
	ApplicationID string `json:"application_id"`
	BrandID       string `json:"brand_id"`
	VerifierRef   string `json:"verifier_ref"`
	Report        string `json:"report,omitempty"`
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
}

var bioreWorkspaceScope = taskWorkspaceScopeKey{"P4", bioreToolkitApp, bioreToolkitBrand}

func (c *SharedWorkloadConfig) WorkspaceEnabled() bool {
	return c != nil && (c.WorkspaceVerifierRef != "" || len(c.WorkspaceScopes) != 0)
}

func (c *SharedWorkloadConfig) validateWorkspaceScopes(reviewPilots map[ReviewPilotScope]bool) error {
	rapido := c.RapidoCollection
	if rapido != nil && (!validID(rapido.BrandID) || !validID(rapido.ApplicationID) ||
		rapido.BrandID == "UNVERIFIED" || rapido.ApplicationID == "UNVERIFIED" ||
		rapido.ApplicationID == bioreToolkitApp || additionalReviewApplication(rapido.ApplicationID)) {
		return errors.New("INVALID_RAPIDO_COLLECTION_SCOPE")
	}
	if len(c.WorkspaceScopes) == 0 {
		if rapido != nil {
			return errors.New("RAPIDO_COLLECTION_WORKSPACE_REQUIRED")
		}
		return nil
	}
	invalid := errors.New("INVALID_TASK_WORKSPACE_SCOPE")
	if c.VerifierRef == "" || len(c.WorkspaceScopes) > 12 {
		return invalid
	}
	seenScopes := map[taskWorkspaceScopeKey]bool{bioreWorkspaceScope: true}
	var rapidoMatched bool
	seenRefs := map[string]bool{c.VerifierRef: true, c.SigningKeyRef: true, c.WorkspaceVerifierRef: true}
	for _, scope := range c.WorkspaceScopes {
		key := scope.scopeKey()
		ref := scope.VerifierRef
		if !validID(scope.BrandID) || seenScopes[key] || seenRefs[ref] ||
			!beeSecretReference.MatchString(ref) || strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") {
			return invalid
		}
		switch scope.ModuleID {
		case "P4":
			pair := ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
			devicePilot := reviewPilots[pair]
			rapidoCollection := rapido != nil && *rapido == pair
			rapidoMatched = rapidoMatched || rapidoCollection
			collectionApp := scope.ApplicationID == ritualsPriceAuditApp || scope.ApplicationID == columbiaSITApplication
			if scope.Report != "" || (!devicePilot && !collectionApp && !rapidoCollection) {
				return invalid
			}
		case "P1":
			if !scope.validP1Workspace() {
				return invalid
			}
		default:
			return invalid
		}
		seenScopes[key] = true
		seenRefs[ref] = true
	}
	if rapido != nil && !rapidoMatched {
		return errors.New("RAPIDO_COLLECTION_WORKSPACE_REQUIRED")
	}
	return nil
}

// Validate the exact prior scope for configuration digests and recovery only.
// Runtime grants and service credentials are checked independently.
func (s TaskWorkspaceScope) validP1Workspace() bool {
	switch s.ApplicationID {
	case bioreDailyApp:
		return s.BrandID == bioreToolkitBrand && len(s.Report) <= 200 &&
			strings.TrimSpace(s.Report) == s.Report && strings.IndexFunc(s.Report, unicode.IsControl) < 0
	case anfHcoDailyWorkspaceApp:
		return (s.BrandID == anfToolkitBrand || s.BrandID == hcoToolkitBrand) && s.Report == ""
	default:
		return false
	}
}

func loadWorkspaceGrants(c *SharedWorkloadConfig, vault SecretStore, archiveFingerprint string) (map[taskWorkspaceScopeKey]taskWorkspaceGrant, error) {
	grants := make(map[taskWorkspaceScopeKey]taskWorkspaceGrant, len(c.WorkspaceScopes)+1)
	bioreVerifier, err := loadWorkspaceVerifier(c, vault, archiveFingerprint)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{archiveFingerprint: true}
	if bioreVerifier != "" {
		grants[bioreWorkspaceScope] = taskWorkspaceGrant{verifier: bioreVerifier}
		seen[bioreVerifier] = true
	}
	for _, scope := range c.WorkspaceScopes {
		verifier, err := vault.Get(scope.VerifierRef)
		if err != nil || !validSHA256(verifier) || seen[verifier] {
			return nil, errors.New("TASK_WORKSPACE_VERIFIER_UNAVAILABLE")
		}
		grants[scope.scopeKey()] = taskWorkspaceGrant{verifier: verifier, report: scope.Report}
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
