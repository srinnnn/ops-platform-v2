package core

import (
	"os"
	"strings"
	"testing"
)

func beeNotificationProviderFixture(t *testing.T) Config {
	t.Helper()
	c, _ := beeProviderFixture(t)
	c.TaskNotifications = &TaskNotificationConfig{AppID: "cli_synthetic_notification", SecretRef: "notification-app"}
	c.SecretProvider.Bindings["notification-app"] = "OPS_CORE_TASK_NOTIFICATION_APP_SECRET"
	return c
}

func TestBEETaskNotificationSecretSnapshot(t *testing.T) {
	c := beeNotificationProviderFixture(t)
	const name = "OPS_CORE_TASK_NOTIFICATION_APP_SECRET"
	const value = " synthetic-notification-secret "
	t.Setenv(name, value)
	if err := c.validateSecretProvider(); err != nil {
		t.Fatal("notification role rejected", err)
	}
	vault, err := NewSecretStore(c)
	if err != nil {
		t.Fatal("notification snapshot rejected", err)
	}
	got, err := vault.Get(c.TaskNotifications.SecretRef)
	if err != nil || got != value {
		t.Fatal("notification secret was not preserved")
	}
	t.Setenv(name, "changed-synthetic-notification-secret")
	got, err = vault.Get(c.TaskNotifications.SecretRef)
	if err != nil || got != value {
		t.Fatal("notification snapshot changed at runtime")
	}
	if err := vault.Put(c.TaskNotifications.SecretRef, "replacement"); err == nil {
		t.Fatal("notification secret store is writable")
	}
	if err := vault.Delete(c.TaskNotifications.SecretRef); err == nil {
		t.Fatal("notification secret store allows deletion")
	}
}

func TestBEETaskNotificationSecretMappingRejected(t *testing.T) {
	cases := map[string]func(*Config){
		"missing-binding":    func(c *Config) { delete(c.SecretProvider.Bindings, "notification-app") },
		"missing-ref":        func(c *Config) { c.TaskNotifications.SecretRef = "" },
		"oidc-variable":      func(c *Config) { c.SecretProvider.Bindings["notification-app"] = "OPS_CORE_OIDC_CLIENT_SECRET" },
		"signing-variable":   func(c *Config) { c.SecretProvider.Bindings["notification-app"] = "OPS_CORE_SIGNING_KEY_V2" },
		"arbitrary-variable": func(c *Config) { c.SecretProvider.Bindings["notification-app"] = "PATH" },
		"duplicate-ref": func(c *Config) {
			c.TaskNotifications.SecretRef = c.ClientSecretRef
			delete(c.SecretProvider.Bindings, "notification-app")
		},
		"disabled-with-binding": func(c *Config) { c.TaskNotifications = nil },
		"transient-ref": func(c *Config) {
			c.TaskNotifications.SecretRef = "oauth-notification"
			c.SecretProvider.Bindings["oauth-notification"] = c.SecretProvider.Bindings["notification-app"]
			delete(c.SecretProvider.Bindings, "notification-app")
		},
		"notification-used-for-oidc": func(c *Config) {
			c.SecretProvider.Bindings[c.ClientSecretRef] = "OPS_CORE_TASK_NOTIFICATION_APP_SECRET"
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			c := beeNotificationProviderFixture(t)
			change(&c)
			if err := c.validateSecretProvider(); err == nil || err.Error() != "SECRET_PROVIDER_CONFIGURATION_INVALID" {
				t.Fatal("invalid notification mapping was not rejected")
			}
			if vault, err := NewSecretStore(c); err == nil || vault != nil {
				t.Fatal("invalid mapping created a secret store")
			}
		})
	}
}

func TestBEETaskNotificationSecretMissingMaterial(t *testing.T) {
	cases := []string{"", "   ", "bad\nvalue", strings.Repeat("x", maxBEESecretBytes+1)}
	for i, value := range cases {
		t.Run(string(rune('a'+i)), func(t *testing.T) {
			c := beeNotificationProviderFixture(t)
			t.Setenv("OPS_CORE_TASK_NOTIFICATION_APP_SECRET", value)
			if err := c.validateSecretProvider(); err != nil {
				t.Fatal("pure validation read secret material", err)
			}
			if vault, err := NewSecretStore(c); err == nil || vault != nil || err.Error() != "SECRET_UNAVAILABLE" {
				t.Fatal("invalid notification secret was not rejected")
			}
		})
	}
	t.Run("unset", func(t *testing.T) {
		c := beeNotificationProviderFixture(t)
		t.Setenv("OPS_CORE_TASK_NOTIFICATION_APP_SECRET", "temporary-synthetic")
		if err := os.Unsetenv("OPS_CORE_TASK_NOTIFICATION_APP_SECRET"); err != nil {
			t.Fatal(err)
		}
		if vault, err := NewSecretStore(c); err == nil || vault != nil || err.Error() != "SECRET_UNAVAILABLE" {
			t.Fatal("missing notification secret was not rejected")
		}
	})
}

func TestBEETaskNotificationDisabledPreservesLegacyProvider(t *testing.T) {
	c, _ := beeProviderFixture(t)
	t.Setenv("OPS_CORE_TASK_NOTIFICATION_APP_SECRET", "ignored-synthetic")
	vault, err := NewSecretStore(c)
	if err != nil {
		t.Fatal("disabled notification changed provider", err)
	}
	if _, err := vault.Get("notification-app"); err == nil {
		t.Fatal("unbound notification secret was accessible")
	}
}
