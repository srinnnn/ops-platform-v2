package core

import (
	"crypto/hmac"
	"errors"
	"maps"
	"slices"
)

const ritualsWorkspaceRef = "bee-rituals-workspace"
const ritualsWorkspaceEnv = "OPS_CORE_TASK_WORKSPACE_RITUALS_SECRET_SHA256"

var approvedReviewWorkspaces = []TaskWorkspaceScope{
	{ModuleID: "P4", BrandID: "e4df136a99874a164cf5910e8f8921c9", ApplicationID: "p4-anf-hco-review", VerifierRef: "bee-pilot-anf"},
	{ModuleID: "P4", BrandID: "ac21743329a6a4f80f7be4438c19c5ef", ApplicationID: "p4-anf-hco-review", VerifierRef: "bee-pilot-hco"},
	{ModuleID: "P4", BrandID: bapeToolkitBrand, ApplicationID: bapeToolkitApp, VerifierRef: "bee-bape-workspace"},
	{ModuleID: "P4", BrandID: rapidoSITBrand, ApplicationID: rapidoSITApplication, VerifierRef: "bee-rapido-workspace"},
	{ModuleID: "P4", BrandID: columbiaSITBrand, ApplicationID: columbiaSITApplication, VerifierRef: "bee-columbia-workspace"},
	{ModuleID: "P4", BrandID: ritualsPriceAuditBrand, ApplicationID: ritualsPriceAuditApp, VerifierRef: ritualsWorkspaceRef},
}

var approvedReviewVerifierBindings = map[string]string{
	"bee-bape-workspace":     "OPS_CORE_TASK_WORKSPACE_BAPE_SECRET_SHA256",
	"bee-rapido-workspace":   "OPS_CORE_TASK_WORKSPACE_RAPIDO_SECRET_SHA256",
	"bee-columbia-workspace": "OPS_CORE_TASK_WORKSPACE_COLUMBIA_SECRET_SHA256",
}

// ApprovedReviewEnrollmentPeer reconstructs the exact predecessor of a target.
// Keep 2 <-> 5 unchanged. A six-scope target only accepts the five-scope predecessor.
// All other configuration bytes participate unchanged in the predecessor digest.
func ApprovedReviewEnrollmentPeer(c Config) (Config, error) {
	invalid := errors.New("SOURCE_RENEW_REVIEW_SCOPE_INVALID")
	if c.HA == nil || c.HA.DeploymentEnvironment != "sit" || c.HA.ClusterID != "rsc-1zu-ops-core-sit" ||
		c.DatabaseDriver != "postgres" || c.SecretProvider == nil || c.SecretProvider.Type != "bee-env" ||
		!c.PortableReviewSessions || c.SharedWorkload == nil || c.SharedWorkload.RapidoCollection != nil {
		return Config{}, invalid
	}
	w := c.SharedWorkload
	n := len(w.WorkspaceScopes)
	if (n != 2 && n != 5 && !(basePlatformDelivery && n == 6)) || !slices.Equal(w.WorkspaceScopes, approvedReviewWorkspaces[:n]) ||
		len(w.ReviewPilots) != n || len(c.PortableReviewClosureScopes) != n {
		return Config{}, invalid
	}
	for i, scope := range w.WorkspaceScopes {
		pilot := ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
		if w.ReviewPilots[i] != pilot || c.PortableReviewClosureScopes[i] != pilot {
			return Config{}, invalid
		}
	}
	for ref, env := range approvedReviewVerifierBindings {
		value, exists := c.SecretProvider.Bindings[ref]
		if n == 2 && exists || n >= 5 && (!exists || value != env) {
			return Config{}, invalid
		}
	}
	ritualsEnv, hasRituals := c.SecretProvider.Bindings[ritualsWorkspaceRef]
	if n == 6 && ritualsEnv != ritualsWorkspaceEnv || n != 6 && hasRituals {
		return Config{}, invalid
	}
	next := c
	provider, workload := *c.SecretProvider, *w
	provider.Bindings = maps.Clone(provider.Bindings)
	if provider.Bindings == nil {
		provider.Bindings = map[string]string{}
	}
	next.SecretProvider, next.SharedWorkload = &provider, &workload
	if n == 6 {
		delete(provider.Bindings, ritualsWorkspaceRef)
	}
	count := 5
	if n == 5 {
		count = 2
	}
	workload.WorkspaceScopes = slices.Clone(approvedReviewWorkspaces[:count])
	workload.ReviewPilots = nil
	next.PortableReviewClosureScopes = nil
	for _, scope := range workload.WorkspaceScopes {
		pilot := ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
		workload.ReviewPilots = append(workload.ReviewPilots, pilot)
		next.PortableReviewClosureScopes = append(next.PortableReviewClosureScopes, pilot)
	}
	for ref, env := range approvedReviewVerifierBindings {
		if count == 5 {
			provider.Bindings[ref] = env
		} else {
			delete(provider.Bindings, ref)
		}
	}
	return next, nil
}

func approvedReviewEnrollmentContract(c Config, next HAContract, previous string, vault SecretStore,
	keys, auditKeys map[string][]byte) (HAContract, error) {
	c = c.withDefaults()
	peer, err := ApprovedReviewEnrollmentPeer(c)
	if err != nil {
		return HAContract{}, err
	}
	// Rollback still verifies all three existing verifier values. The ordinary
	// target snapshot does not contain references removed by the rollback.
	peerVault, err := NewSecretStore(peer)
	if err != nil {
		return HAContract{}, err
	}
	comparisonVault := peerVault
	if len(c.SharedWorkload.WorkspaceScopes) == 6 {
		// The old five-scope snapshot has no Rituals key. Verify all target
		// values, including that new reference, against the startup snapshot.
		comparisonVault, err = NewSecretStore(c)
		if err != nil {
			return HAContract{}, err
		}
	}
	roles, err := c.beeSecretRoles()
	if err != nil {
		return HAContract{}, err
	}
	for ref := range roles {
		if _, removed := approvedReviewVerifierBindings[ref]; removed && len(peer.SharedWorkload.WorkspaceScopes) == 2 {
			continue
		}
		a, e1 := vault.Get(ref)
		source := peerVault
		if ref == ritualsWorkspaceRef {
			source = comparisonVault
		}
		b, e2 := source.Get(ref)
		if e1 != nil || e2 != nil || !hmac.Equal([]byte(a), []byte(b)) {
			return HAContract{}, errors.New("SOURCE_RENEW_CONFIG_INVALID")
		}
	}
	return withWorkloadConfigDigest(peer, peerVault, contractAtSource(peer, next, previous, keys, auditKeys))
}
