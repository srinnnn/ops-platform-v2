package core

import (
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
)

const beePublicOriginVariable = "OPS_CORE_PUBLIC_ORIGIN"

// Only the opt-in BEE SIT configuration reads this nonsecret variable. Existing
// OSVault/file configurations retain their original behavior and HA digest.
func (c Config) validateBEEPublicOriginMode() error {
	if c.BEEPublicOriginEnv != beePublicOriginVariable || c.Mode != "production" ||
		c.EnableLocal || c.SecretProvider == nil || c.SecretProvider.Type != "bee-env" ||
		c.HA == nil || c.HA.DeploymentEnvironment != "sit" || !c.validSITReplicaCount() {
		return errors.New("BEE_PUBLIC_ORIGIN_CONFIGURATION_INVALID")
	}
	return nil
}

func validBEEPublicOrigin(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if strings.HasSuffix(u.Host, ":") {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return false
		}
	}
	return len(raw) <= 2048 && strings.TrimSpace(raw) == raw &&
		strings.HasPrefix(raw, "https://") && u.Scheme == "https" && u.Hostname() != "" &&
		u.User == nil && u.Opaque == "" && u.Path == "" && u.RawPath == "" &&
		u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" && !strings.Contains(raw, "#")
}

func (c *Config) resolveBEEPublicOrigin() error {
	if c.BEEPublicOriginEnv == "" {
		return nil
	}
	if err := c.validateBEEPublicOriginMode(); err != nil {
		return err
	}
	// Do not silently override an explicitly supplied URL or mask conflicting
	// file/environment settings. The bundled profile leaves these fields empty.
	if c.PublicOrigin != "" || c.RedirectURI != "" || c.PostLogoutURI != "" {
		return errors.New("BEE_PUBLIC_ORIGIN_CONFIGURATION_INVALID")
	}
	origin := os.Getenv(beePublicOriginVariable)
	if origin == "" {
		return errors.New("BEE_PUBLIC_ORIGIN_REQUIRED")
	}
	if !validBEEPublicOrigin(origin) {
		return errors.New("BEE_PUBLIC_ORIGIN_INVALID")
	}
	c.PublicOrigin = origin
	c.RedirectURI = origin + "/api/core/v1/auth/callback"
	c.PostLogoutURI = origin + "/"
	return nil
}

// Validate already-resolved configurations too, including direct NewApp calls.
// This never rereads the environment: the effective URLs enter the HA digest.
func (c Config) validateBEEPublicOrigin() error {
	if c.BEEPublicOriginEnv == "" {
		return nil
	}
	if err := c.validateBEEPublicOriginMode(); err != nil {
		return err
	}
	if !validBEEPublicOrigin(c.PublicOrigin) || c.RedirectURI != c.PublicOrigin+"/api/core/v1/auth/callback" ||
		c.PostLogoutURI != c.PublicOrigin+"/" {
		return errors.New("BEE_PUBLIC_ORIGIN_INVALID")
	}
	return nil
}
