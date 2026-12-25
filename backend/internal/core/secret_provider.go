package core

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// SecretProviderConfig contains references and environment variable names only.
// Omission preserves the existing OS credential provider. BEE is explicitly
// selected; the presence of an environment variable never selects a provider.
type SecretProviderConfig struct {
	Type     string            `json:"type"`
	Bindings map[string]string `json:"bindings"`
}

const maxBEESecretBytes = 64 << 10

var beeSecretReference = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$`)
var beeVersionedKeyName = regexp.MustCompile(`^OPS_CORE_(SIGNING|ENCRYPTION|DOMAIN_HMAC|AUDIT_CURSOR|SHARED_TASK)_KEY_V[1-9][0-9]{0,3}$`)
var beeScopedWorkspaceName = regexp.MustCompile(`^OPS_CORE_TASK_WORKSPACE_[A-Z][A-Z0-9_]{0,39}_SECRET_SHA256$`)

type beeSecretRole string

const (
	beeWorkloadVerifierRole  beeSecretRole = "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256"
	beeWorkspaceVerifierRole beeSecretRole = "workspace-verifier"
	beeScopedWorkspaceRole   beeSecretRole = "OPS_CORE_TASK_WORKSPACE_"
	beeP1MetricsRole         beeSecretRole = "OPS_CORE_P1_TASK_METRICS_TOKEN"
	beeP4MetricsRole         beeSecretRole = "OPS_CORE_P4_TASK_METRICS_TOKEN"
	beeDatabaseRole          beeSecretRole = "OPS_CORE_DB_PASSWORD"
	beeOIDCRole              beeSecretRole = "OPS_CORE_OIDC_CLIENT_SECRET"
	beeNotificationRole      beeSecretRole = "OPS_CORE_TASK_NOTIFICATION_APP_SECRET"
	beeSigningRole           beeSecretRole = "OPS_CORE_SIGNING_KEY_V"
	beeEncryptRole           beeSecretRole = "OPS_CORE_ENCRYPTION_KEY_V"
	beeDomainRole            beeSecretRole = "OPS_CORE_DOMAIN_HMAC_KEY_V"
	beeSharedTaskRole        beeSecretRole = "OPS_CORE_SHARED_TASK_KEY_V"
	beeCursorRole            beeSecretRole = "OPS_CORE_AUDIT_CURSOR_KEY_V"
)

func (r beeSecretRole) isKey() bool {
	return r != beeWorkloadVerifierRole && r != beeWorkspaceVerifierRole && r != beeScopedWorkspaceRole && r != beeDatabaseRole && r != beeOIDCRole && r != beeNotificationRole && r != beeP1MetricsRole && r != beeP4MetricsRole
}

func (r beeSecretRole) accepts(name string) bool {
	if r == beeWorkspaceVerifierRole {
		legacy, ok := reviewProfiles["legacy"]
		return ok && legacy.Code != "" && name == "OPS_CORE_P4_"+legacy.Code+"_WORKSPACE_SECRET_SHA256"
	}
	if r == beeScopedWorkspaceRole {
		return beeScopedWorkspaceName.MatchString(name)
	}
	if !r.isKey() {
		return name == string(r)
	}
	return strings.HasPrefix(name, string(r)) && beeVersionedKeyName.MatchString(name)
}

// beeSecretRoles validates the complete mapping without reading environment
// values. Thus configuration/fingerprint inspection has no credential access.
func (c Config) beeSecretRoles() (map[string]beeSecretRole, error) {
	invalid := errors.New("SECRET_PROVIDER_CONFIGURATION_INVALID")
	p := c.SecretProvider
	if p == nil {
		return nil, nil
	}
	if p.Type != "bee-env" || c.HA == nil || (c.Mode != "production" && c.Mode != "test") || len(p.Bindings) > 20 {
		return nil, invalid
	}
	roles := make(map[string]beeSecretRole)
	add := func(ref string, role beeSecretRole) bool {
		if !beeSecretReference.MatchString(ref) || strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") {
			return false
		}
		if _, exists := roles[ref]; exists {
			return false
		}
		roles[ref] = role
		return true
	}
	if !(c.Mode == "test" && c.DatabaseDriver == "sqlite") && !add(c.DatabaseSecretRef, beeDatabaseRole) {
		return nil, invalid
	}
	if c.ClientSecretRef != "" || c.Issuer != "" || c.ClientID != "" || c.RedirectURI != "" {
		if !add(c.ClientSecretRef, beeOIDCRole) {
			return nil, invalid
		}
	}
	if !add(c.HA.SigningSecretRef, beeSigningRole) || !add(c.HA.EncryptionSecretRef, beeEncryptRole) {
		return nil, invalid
	}
	if c.UACDomainAccountMapping {
		if err := c.validateUACDomainAccountKeys(); err != nil {
			return nil, invalid
		}
		for _, ref := range c.UACDomainAccountKeyRefs {
			if !add(ref, beeDomainRole) {
				return nil, invalid
			}
		}
	}
	if a := c.AuditDashboard; a != nil {
		if a.CursorKeyRefs[a.ActiveCursorKey] == "" || len(a.CursorKeyRefs) > 8 {
			return nil, invalid
		}
		for version, ref := range a.CursorKeyRefs {
			if !validID(version) || len(version) > 32 || strings.Contains(version, ".") || !validID(ref) || !add(ref, beeCursorRole) {
				return nil, invalid
			}
		}
	}
	if c.SharedWorkload != nil && c.SharedWorkload.VerifierRef != "" && !add(c.SharedWorkload.VerifierRef, beeWorkloadVerifierRole) {
		return nil, invalid
	}
	if c.SharedWorkload != nil && c.SharedWorkload.WorkspaceVerifierRef != "" && !add(c.SharedWorkload.WorkspaceVerifierRef, beeWorkspaceVerifierRole) {
		return nil, invalid
	}
	if c.SharedWorkload != nil && !add(c.SharedWorkload.SigningKeyRef, beeSharedTaskRole) {
		return nil, invalid
	}
	if c.SharedWorkload != nil {
		for _, scope := range c.SharedWorkload.WorkspaceScopes {
			if !add(scope.VerifierRef, beeScopedWorkspaceRole) {
				return nil, invalid
			}
		}
	}
	if d := c.TaskDashboard; d != nil {
		if (d.P1 != nil && !add(d.P1.SecretRef, beeP1MetricsRole)) ||
			(d.P4 != nil && !add(d.P4.SecretRef, beeP4MetricsRole)) {
			return nil, invalid
		}
	}
	if c.TaskNotifications != nil && !add(c.TaskNotifications.SecretRef, beeNotificationRole) {
		return nil, invalid
	}
	if len(roles) != len(p.Bindings) {
		return nil, invalid
	}
	seen := make(map[string]bool, len(roles))
	for ref, role := range roles {
		name := p.Bindings[ref]
		if !role.accepts(name) || seen[name] {
			return nil, invalid
		}
		seen[name] = true
	}
	return roles, nil
}

func (c Config) validateSecretProvider() error {
	_, err := c.beeSecretRoles()
	return err
}

// NewSecretStore snapshots the explicitly bound BEE secrets at process startup.
// Static values cannot be mutated by the application. OAuth/session writes must
// use setupHA's existing authenticated-encryption database store; HA is required
// even for a single BEE SIT instance. No missing value falls back to OSVault.
func NewSecretStore(c Config) (SecretStore, error) {
	if c.SecretProvider == nil {
		return OSVault{}, nil
	}
	roles, err := c.beeSecretRoles()
	if err != nil {
		return nil, err
	}
	values := make(map[string]string, len(roles))
	seenKeys := make(map[[32]byte]bool)
	for ref, role := range roles {
		value, exists := os.LookupEnv(c.SecretProvider.Bindings[ref])
		if !exists || !validBEESecretValue(value) {
			return nil, fail("SECRET_UNAVAILABLE", 503)
		}
		if role.isKey() {
			key, err := base64.StdEncoding.Strict().DecodeString(value)
			if err != nil || len(key) != 32 || base64.StdEncoding.EncodeToString(key) != value {
				return nil, fail("SECRET_UNAVAILABLE", 503)
			}
			var material [32]byte
			copy(material[:], key)
			if seenKeys[material] {
				return nil, fail("SECRET_UNAVAILABLE", 503)
			}
			seenKeys[material] = true
		}
		values[ref] = value
	}
	return &beeEnvVault{values: values}, nil
}

// Validate the bytes returned by the platform without normalizing them. Kept
// separate so invalid UTF-8 and size limits can also be tested on platforms
// whose environment APIs cannot represent those inputs (notably Windows).
func validBEESecretValue(value string) bool {
	return len(value) > 0 && len(value) <= maxBEESecretBytes && utf8.ValidString(value) &&
		strings.TrimSpace(value) != "" && strings.IndexFunc(value, unicode.IsControl) < 0
}

type beeEnvVault struct{ values map[string]string }

func (*beeEnvVault) Synthetic() bool { return false }

func (v *beeEnvVault) Get(ref string) (string, error) {
	value, exists := v.values[ref]
	if !exists {
		return "", fail("SECRET_UNAVAILABLE", 503)
	}
	return value, nil
}

func (*beeEnvVault) Put(string, string) error { return fail("SECRET_READ_ONLY", 503) }
func (*beeEnvVault) Delete(string) error      { return fail("SECRET_READ_ONLY", 503) }

// Prevent accidental formatting (including %#v) from printing the snapshot.
func (*beeEnvVault) Format(state fmt.State, _ rune) {
	_, _ = io.WriteString(state, "bee-env SecretStore [REDACTED]")
}
