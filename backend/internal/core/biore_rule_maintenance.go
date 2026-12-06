package core

import (
	"errors"
	"io"
	"net/url"
	"os"
	"strings"

	"gorm.io/gorm"
)

type BioreRuleMaintenanceTarget struct {
	Config
	fiveBase        *Config
	hcoRecoveryBase *Config
}

// Select the same deployed profile as bee-start; a bridge or an unset mode is
// not an active pilot. The test path only accepts a dedicated loopback fixture.
func BioreRuleMaintenanceProfile(c Config, mode, fingerprint string) (BioreRuleMaintenanceTarget, error) {
	actual, err := DatabaseFingerprint(c)
	denied := errors.New("REPORT_RULES_TARGET_MISMATCH")
	if err != nil || c.DatabaseDriver != "postgres" || fingerprint == "" || fingerprint != actual {
		return BioreRuleMaintenanceTarget{}, denied
	}
	if c.Mode == "test" {
		u, err := url.Parse(c.DatabaseDSN)
		if err != nil || (u.Hostname() != "127.0.0.1" && u.Hostname() != "::1") || !strings.HasPrefix(u.Path, "/ops_core_test_") ||
			!validID(strings.TrimPrefix(u.Path, "/")) || !c.BioreReportRuleScopeEnabled() || mode != "" || (c.HA != nil && c.HA.DeploymentEnvironment != "sit") {
			return BioreRuleMaintenanceTarget{}, denied
		}
		return BioreRuleMaintenanceTarget{Config: c}, nil
	}
	if actual != sitWorkspaceDBFingerprint {
		return BioreRuleMaintenanceTarget{}, denied
	}
	var next Config
	var fiveBase *Config
	var hcoRecoveryBase *Config
	switch mode {
	case "pilot-active":
		_, next, err = SITPilotWorkspaceProfiles(c)
	case "portable-active":
		_, next, err = SITPortableReviewProfiles(c)
	case HCOClosureActive:
		_, next, err = SITHCOClosureProfiles(c)
	case HCOClosureCompatibleRestore:
		next, _, err = SITHCOClosureProfiles(c)
		hcoRecoveryBase = &c
	case FiveScopeActive, FiveReleaseActive:
		_, next, err = SITFiveWorkspaceProfiles(c)
		fiveBase = &c
	default:
		return BioreRuleMaintenanceTarget{}, denied
	}
	if err != nil || !next.BioreReportRuleScopeEnabled() {
		return BioreRuleMaintenanceTarget{}, denied
	}
	return BioreRuleMaintenanceTarget{Config: next, fiveBase: fiveBase, hcoRecoveryBase: hcoRecoveryBase}, nil
}

func readBioreRuleFiles(directory string) (map[string]string, error) {
	source, err := os.OpenRoot(directory)
	if err != nil {
		return nil, errors.New("REPORT_RULE_FILES_INVALID")
	}
	defer source.Close()
	files := make(map[string]string, len(bioreRuleNames))
	for _, name := range bioreRuleNames {
		file, err := source.Open(name)
		if err != nil {
			return nil, errors.New("REPORT_RULE_FILES_INVALID")
		}
		stat, err := file.Stat()
		if err != nil || !stat.Mode().IsRegular() || stat.Size() > bioreRuleMaxBytes {
			file.Close()
			return nil, errors.New("REPORT_RULE_FILES_INVALID")
		}
		raw, err := io.ReadAll(io.LimitReader(file, bioreRuleMaxBytes+1))
		file.Close()
		if err != nil || len(raw) > bioreRuleMaxBytes {
			return nil, errors.New("REPORT_RULE_FILES_INVALID")
		}
		files[name] = string(raw)
	}
	return files, nil
}

type BioreRuleChange struct {
	Version, ExpectedActive, Directory, Reason string
}

// ManageBioreReportRules is used only by the explicit operator commands. The
// actual HA contract and current operator are checked inside the write transaction.
func (target BioreRuleMaintenanceTarget) ManageBioreReportRules(db *gorm.DB, vault SecretStore, change *BioreRuleChange) (string, error) {
	c := target.Config
	id, err := UACRegistrationOperator()
	if err != nil || !validID(c.BioreRuleOperators[id]) {
		return "", errors.New("REPORT_RULES_OPERATOR_DENIED")
	}
	var expected *HAContract
	var five *fiveScopeRollout
	if c.Mode != "test" {
		if c.HA == nil || c.HA.DeploymentEnvironment != "sit" || c.HA.ExpectedDatabaseFingerprint != sitWorkspaceDBFingerprint || !c.BioreReportRuleScopeEnabled() {
			return "", errors.New("REPORT_RULES_TARGET_MISMATCH")
		}
		if target.hcoRecoveryBase != nil {
			rollout, _, err := hcoClosureRollout(*target.hcoRecoveryBase, vault)
			if err != nil {
				return "", err
			}
			expected = &rollout.compatible
		} else if target.fiveBase != nil {
			rollout, err := fiveScopeContracts(*target.fiveBase, c, vault)
			if err != nil {
				return "", err
			}
			five = &rollout
		} else {
			e, err := ExpectedHAContract(c, vault)
			if err != nil {
				return "", err
			}
			expected = &e
		}
	} else {
		fp, err := DatabaseFingerprint(c)
		if err != nil {
			return "", err
		}
		if _, err = BioreRuleMaintenanceProfile(c, "", fp); err != nil {
			return "", err
		}
	}
	authorize := func(tx *gorm.DB) (Principal, error) {
		if five != nil {
			pair, current, err := five.registered(tx, true)
			if err != nil || current != pair.after {
				return Principal{}, errors.New("REPORT_RULES_REGISTERED_SCOPE_MISMATCH")
			}
		} else if expected != nil {
			var live HAContract
			if err := lock(tx).Take(&live, "id = ?", "core").Error; err != nil || live != *expected {
				return Principal{}, errors.New("REPORT_RULES_REGISTERED_SCOPE_MISMATCH")
			}
		}
		return activeAdminPublisher(tx, c.BioreRuleOperators[id])
	}
	if change == nil {
		return "", migrateBioreReportRules(db, authorize)
	}
	if !validID(change.Reason) || (change.ExpectedActive != "" && !validID(change.ExpectedActive)) {
		return "", errors.New("REPORT_RULE_CHANGE_INVALID")
	}
	files, err := readBioreRuleFiles(change.Directory)
	if err != nil {
		return "", err
	}
	return publishBioreReportRules(db, change.Version, change.ExpectedActive, files, change.Reason, authorize)
}
