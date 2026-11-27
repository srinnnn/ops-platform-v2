package core

import (
	"errors"
	"strings"
	"unicode"
)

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
	verifier string
	report   string
}

var bioreWorkspaceScope = taskWorkspaceScopeKey{"P4", bioreToolkitApp, bioreToolkitBrand}

func (c *SharedWorkloadConfig) WorkspaceEnabled() bool {
	return c != nil && (c.WorkspaceVerifierRef != "" || len(c.WorkspaceScopes) != 0)
}

func (c *SharedWorkloadConfig) validateWorkspaceScopes(reviewPilots map[ReviewPilotScope]bool) error {
	if len(c.WorkspaceScopes) == 0 {
		return nil
	}
	invalid := errors.New("INVALID_TASK_WORKSPACE_SCOPE")
	if c.VerifierRef == "" || len(c.WorkspaceScopes) > 12 {
		return invalid
	}
	seenScopes := map[taskWorkspaceScopeKey]bool{bioreWorkspaceScope: true}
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
			if scope.Report != "" || !reviewPilots[ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}] {
				return invalid
			}
		case "P1":
			if scope.BrandID != bioreToolkitBrand || scope.ApplicationID != "p1-biore-daily-report" ||
				len(scope.Report) > 200 || strings.TrimSpace(scope.Report) != scope.Report ||
				strings.IndexFunc(scope.Report, unicode.IsControl) >= 0 {
				return invalid
			}
		default:
			return invalid
		}
		seenScopes[key] = true
		seenRefs[ref] = true
	}
	return nil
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
	return grants, nil
}
