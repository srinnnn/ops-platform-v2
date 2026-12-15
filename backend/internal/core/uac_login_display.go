package core

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// Display data is never used for authentication or account matching.
type loginDisplay struct {
	UACID  string `json:"uac_id,omitempty"`
	WorkID string `json:"work_id,omitempty"`
}

func loginDisplayRef(employeeID string) string {
	return "uac-display-" + textHash(employeeID)
}

func (a *App) loginDisplayCipher(employeeID, version string) (cipher.AEAD, []byte, error) {
	const purpose = "ops-core/uac-login-display/v1"
	root := a.uacDomainAccountKeys[version]
	if !a.Config.UACDomainAccountMapping || len(root) != 32 {
		return nil, nil, fail("SECRET_UNAVAILABLE", 503)
	}
	key, err := hkdf.Key(sha256.New, root, nil, purpose, 32)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	aad, _ := json.Marshal([]string{purpose, version, employeeID, a.Config.Issuer, a.Config.ClientID})
	return aead, aad, err
}

func (a *App) saveLoginDisplay(tx *gorm.DB, employeeID string, value loginDisplay, onlyIfMissing bool) error {
	version := a.Config.UACDomainAccountActiveKey
	aead, aad, err := a.loginDisplayCipher(employeeID, version)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	sealed := aead.Seal(nil, nil, raw, aad)
	row := HASecret{Ref: loginDisplayRef(employeeID), Ciphertext: version + ":" + base64.StdEncoding.EncodeToString(sealed)}
	conflict := clause.OnConflict{Columns: []clause.Column{{Name: "ref"}}, DoNothing: onlyIfMissing}
	if !onlyIfMissing {
		conflict.DoUpdates = clause.AssignmentColumns([]string{"ciphertext"})
	}
	return tx.Clauses(conflict).Create(&row).Error
}

func (a *App) openLoginDisplay(employeeID, encoded string) (loginDisplay, error) {
	version, body, ok := strings.Cut(encoded, ":")
	if !ok {
		return loginDisplay{}, fail("SECRET_UNAVAILABLE", 503)
	}
	aead, aad, err := a.loginDisplayCipher(employeeID, version)
	if err != nil {
		return loginDisplay{}, err
	}
	sealed, err := base64.StdEncoding.DecodeString(body)
	if err != nil {
		return loginDisplay{}, fail("SECRET_UNAVAILABLE", 503)
	}
	raw, err := aead.Open(nil, nil, sealed, aad)
	var value loginDisplay
	if err != nil || json.Unmarshal(raw, &value) != nil {
		return loginDisplay{}, fail("SECRET_UNAVAILABLE", 503)
	}
	return value, nil
}

func (a *App) recordVerifiedLogin(tx *gorm.DB, employeeID string, identity oidcIdentity, profile map[string]any) error {
	if !a.Config.UACDomainAccountMapping {
		return nil
	}
	value := loginDisplay{UACID: identity.Subject}
	account := identity.PreferredUsername
	if userInfo, present := profile["preferred_username"]; validUACDomainAccount(account) && (!present || userInfo == account) {
		value.WorkID = account
	} else {
		// An optional, absent or inconsistent claim must not erase a verified
		// account for this subject, or copy one from a different subject.
		var row HASecret
		err := lock(tx).First(&row, "ref = ?", loginDisplayRef(employeeID)).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return a.saveLoginDisplay(tx, employeeID, value, true)
		}
		if err != nil {
			return err
		}
		if old, err := a.openLoginDisplay(employeeID, row.Ciphertext); err == nil && old.UACID == identity.Subject {
			return nil
		}
	}
	return a.saveLoginDisplay(tx, employeeID, value, false)
}

// Read the current registration and display record in the same snapshot.
// Only the superadmin registration endpoint calls this projection.
func (a *App) adminLoginRegistration(tx *gorm.DB, employeeID string) (map[string]string, error) {
	var result struct{ Status, Ciphertext string }
	err := tx.Model(&Employee{}).Select(employeeLoginStatusSQL+", COALESCE(ha_secrets.ciphertext, '') AS ciphertext").
		Joins("LEFT JOIN ha_secrets ON ha_secrets.ref = ?", loginDisplayRef(employeeID)).
		Where("employees.id = ?", employeeID).Take(&result).Error
	if err != nil {
		return nil, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
	}
	out := map[string]string{"employee_id": employeeID, "status": result.Status}
	if !a.Config.UACDomainAccountMapping || result.Status == "UNREGISTERED" || result.Ciphertext == "" {
		return out, nil
	}
	value, err := a.openLoginDisplay(employeeID, result.Ciphertext)
	if err != nil {
		return nil, err
	}
	if result.Status == "BOUND" && value.UACID != "" {
		out["uac_id"] = value.UACID
	}
	if value.WorkID != "" {
		out["work_id"] = value.WorkID
	}
	return out, nil
}
