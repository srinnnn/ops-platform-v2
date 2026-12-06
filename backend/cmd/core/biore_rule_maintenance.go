package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
)

func maintainBioreRules(c core.Config, expectedDB string, change *core.BioreRuleChange) error {
	target, err := core.BioreRuleMaintenanceProfile(c, os.Getenv("OPS_CORE_SIT_WORKSPACE_MODE"), expectedDB)
	if err != nil {
		return err
	}
	vault, err := core.NewSecretStore(target.Config)
	if err != nil {
		return errors.New("SECRET_PROVIDER_UNAVAILABLE")
	}
	db, err := core.OpenDB(target.Config, vault)
	if err != nil {
		return errors.New("DATABASE_UNAVAILABLE")
	}
	pool, err := db.DB()
	if err != nil {
		return err
	}
	defer pool.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	sha, err := target.ManageBioreReportRules(db.WithContext(ctx), vault, change)
	if err != nil {
		return err
	}
	if change == nil {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"schema": "0013_biore_report_rules"})
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]string{"version": change.Version, "sha256": sha})
}
