package core

import (
	"crypto/hmac"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"slices"
	"strings"
)

type reviewEnrollmentList struct {
	workspaces []TaskWorkspaceScope
	pilots     []ReviewPilotScope
	shops      map[ReviewPilotScope]string
	bindings   map[string]string
}

func resolveReviewEnrollment(roles []string, profiles map[string]reviewProfile) (reviewEnrollmentList, bool) {
	list := reviewEnrollmentList{shops: map[ReviewPilotScope]string{}, bindings: map[string]string{}}
	if len(roles) == 0 || slices.Contains(roles, "primary") != slices.Contains(roles, "partner") {
		return list, false
	}
	for _, role := range roles {
		p, ok := profiles[role]
		if !ok || len(reviewProfiles) > 0 && reviewProfiles[role] != p || list.bindings[p.VerifierRef] != "" {
			return list, false
		}
		pilot := ReviewPilotScope{BrandID: p.BrandID, ApplicationID: p.ApplicationID}
		list.workspaces = append(list.workspaces, p.workspace())
		list.pilots = append(list.pilots, pilot)
		list.shops[pilot] = p.ShopID
		list.bindings[p.VerifierRef] = p.Environment
	}
	return list, true
}

// Directions are explicit. A registered transition does not authorize its
// reverse, and a target must identify a single predecessor before any DB read.
func reviewEnrollmentTransition(scopes []TaskWorkspaceScope, profiles map[string]reviewProfile) (prior, target reviewEnrollmentList, ok bool) {
	raw := []byte(os.Getenv("OPS_CORE_REVIEW_TRANSITIONS"))
	var edges []map[string]json.RawMessage
	if len(profiles) == 0 || len(raw) > 32768 || !uniquePresetJSON(raw) || json.Unmarshal(raw, &edges) != nil {
		return
	}
	seen := map[string]bool{}
	for _, edge := range edges {
		var from, to []string
		baseOnly := string(edge["base_only"])
		if len(edge) != 3 || (baseOnly != "true" && baseOnly != "false") ||
			json.Unmarshal(edge["from"], &from) != nil || json.Unmarshal(edge["to"], &to) != nil || slices.Equal(from, to) {
			return
		}
		before, validFrom := resolveReviewEnrollment(from, profiles)
		after, validTo := resolveReviewEnrollment(to, profiles)
		key := strings.Join(to, ",")
		if !validFrom || !validTo || seen[key] {
			return
		}
		seen[key] = true
		if slices.Equal(scopes, after.workspaces) && (baseOnly == "false" || basePlatformDelivery) {
			prior, target = before, after
		}
	}
	return prior, target, len(target.workspaces) > 0
}

// ApprovedReviewEnrollmentPeer reconstructs the exact registered predecessor.
// The caller supplies the target only. Existing releases and operation grants
// remain identical and must be valid for both lists.
func ApprovedReviewEnrollmentPeer(c Config) (Config, error) {
	invalid := errors.New("SOURCE_RENEW_REVIEW_SCOPE_INVALID")
	if c.HA == nil || c.HA.DeploymentEnvironment != "sit" || c.HA.ClusterID != "rsc-1zu-ops-core-sit" ||
		c.DatabaseDriver != "postgres" || c.SecretProvider == nil || c.SecretProvider.Type != "bee-env" ||
		!c.PortableReviewSessions || c.SharedWorkload == nil || c.SharedWorkload.CouponCollection != nil {
		return Config{}, invalid
	}
	w := c.SharedWorkload
	profiles := readReviewProfiles(os.Getenv("OPS_CORE_REVIEW_PROFILES"))
	prior, target, ok := reviewEnrollmentTransition(w.WorkspaceScopes, profiles)
	if !ok || !slices.Equal(w.ReviewPilots, target.pilots) || !slices.Equal(c.PortableReviewClosureScopes, target.pilots) {
		return Config{}, invalid
	}
	for _, profile := range profiles {
		ref := profile.VerifierRef
		value, has := c.SecretProvider.Bindings[ref]
		env, expected := target.bindings[ref]
		if has != expected || value != env {
			return Config{}, invalid
		}
	}
	for ref, env := range c.SecretProvider.Bindings {
		if target.bindings[ref] == "" && beeScopedWorkspaceRole.accepts(env) {
			return Config{}, invalid
		}
	}
	if len(w.ReviewRegistrations) > 0 && c.validateSharedWorkload() != nil {
		return Config{}, invalid
	}
	for _, entry := range w.ReviewRegistrations {
		if entry.ShopID == "" || target.shops[entry.ReviewPilotScope] != entry.ShopID || prior.shops[entry.ReviewPilotScope] != entry.ShopID {
			return Config{}, invalid
		}
	}
	next := c.withReviewSnapshot()
	next.ReleasedReviewScopes = slices.Clone(c.ReleasedReviewScopes)
	provider, workload := *c.SecretProvider, *next.SharedWorkload
	provider.Bindings = maps.Clone(provider.Bindings)
	for ref := range target.bindings {
		delete(provider.Bindings, ref)
	}
	maps.Copy(provider.Bindings, prior.bindings)
	workload.WorkspaceScopes = prior.workspaces
	workload.ReviewPilots = prior.pilots
	next.PortableReviewClosureScopes = slices.Clone(prior.pilots)
	next.SecretProvider, next.SharedWorkload = &provider, &workload
	return next, nil
}

func approvedReviewEnrollmentContract(c Config, next HAContract, previous string, vault SecretStore,
	keys, auditKeys map[string][]byte) (HAContract, error) {
	c = c.withDefaults()
	peer, err := ApprovedReviewEnrollmentPeer(c)
	if err != nil {
		return HAContract{}, err
	}
	if err := peer.validate(); err != nil {
		return HAContract{}, err
	}
	// Load every predecessor verifier, including those absent on rollback.
	// Compare the shared and target-only references to the startup snapshot.
	peerVault, err := NewSecretStore(peer)
	if err != nil {
		return HAContract{}, err
	}
	currentVault, err := NewSecretStore(c)
	if err != nil {
		return HAContract{}, err
	}
	for ref := range c.SecretProvider.Bindings {
		source := currentVault
		if _, shared := peer.SecretProvider.Bindings[ref]; shared {
			source = peerVault
		}
		a, e1 := vault.Get(ref)
		b, e2 := source.Get(ref)
		if e1 != nil || e2 != nil || !hmac.Equal([]byte(a), []byte(b)) {
			return HAContract{}, errors.New("SOURCE_RENEW_CONFIG_INVALID")
		}
	}
	return withWorkloadConfigDigest(peer, peerVault, contractAtSource(peer, next, previous, keys, auditKeys))
}
