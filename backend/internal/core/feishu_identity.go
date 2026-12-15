package core

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/srinnnn/ops-core/internal/feishu"
	"gorm.io/gorm"
)

var trustedEmployeeNumberPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
var employeeOpenIDPattern = regexp.MustCompile(`^ou_[A-Za-z0-9_-]{2,125}$`)

type feishuIdentityView struct {
	EmployeeID     string `json:"employee_id"`
	EmployeeNumber string `json:"employee_number"`
	Status         string `json:"status"`
	BindingID      string `json:"binding_id"`
	Revision       int64  `json:"revision"`
	stateID        string `json:"-"`
}

type feishuIdentitySnapshot struct {
	view      feishuIdentityView
	state     FeishuIdentityState
	employee  Employee
	bindings  []TaskNotificationRecipientBinding
	ready     bool
	canLookup bool
}

func feishuPersonBindings(db *gorm.DB, app string) *gorm.DB {
	return db.Model(&TaskNotificationRecipientBinding{}).Where("provider_application_id = ? AND brand_id = ? AND application_id = ? AND kind = ? AND active = ?", app, "", "", "person", true)
}

func providerAlreadyAssigned(db *gorm.DB, app, openID, employeeID string) (bool, error) {
	var count int64
	err := feishuPersonBindings(db, app).Where("provider_id = ? AND employee_id <> ?", openID, employeeID).Count(&count).Error
	return count > 0, err
}

func (a *App) feishuIdentity(db *gorm.DB, id string, forUpdate bool) (feishuIdentitySnapshot, error) {
	s := feishuIdentitySnapshot{view: feishuIdentityView{EmployeeID: id, Status: "UNAVAILABLE", Revision: 1}}
	read := db
	if forUpdate {
		read = lock(db).Session(&gorm.Session{})
	}
	if err := authorizationLookup(read.Take(&s.employee, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return s, err
	}
	if a.Config.TaskNotifications == nil {
		return s, nil
	}
	app := a.Config.TaskNotifications.AppID
	s.view.stateID = digest([]string{app, id})
	ready, err := hasFeishuIdentitySchema(db)
	if err != nil {
		return s, err
	}
	s.ready = ready
	var hr TrustedEmployeeNumber
	if ready {
		if err := read.Take(&s.state, "id = ?", s.view.stateID).Error; err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return s, err
		}
		if s.state.ID != "" {
			if s.state.EmployeeID != id || s.state.ProviderApplicationID != app || s.state.Revision < 1 {
				return s, fail("DEPENDENCY_UNAVAILABLE", 503)
			}
			s.view.Revision = s.state.Revision
		}
		if err := read.Take(&hr, "employee_id = ?", id).Error; err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return s, err
		}
		if !hr.VerifiedAt.IsZero() && !hr.VerifiedAt.After(now()) && trustedEmployeeNumberPattern.MatchString(hr.EmployeeNumber) {
			s.view.EmployeeNumber = hr.EmployeeNumber
		}
	}
	if err := feishuPersonBindings(read, app).Where("employee_id = ?", id).Order("id").Limit(2).Find(&s.bindings).Error; err != nil {
		return s, err
	}
	if len(s.bindings) > 0 {
		s.view.BindingID = s.bindings[0].ID
	}
	if s.state.Status == "REVOKED" && (len(s.bindings) > 1 || s.employee.Status != "ACTIVE" || (hr.EmployeeID != "" && !hr.Active)) {
		s.view.Status = "REVOKED"
		return s, nil
	}
	if s.employee.Status != "ACTIVE" || (hr.EmployeeID != "" && !hr.Active) {
		s.view.Status = "DISABLED"
		return s, nil
	}
	if len(s.bindings) > 1 {
		s.view.Status = "CONFLICT"
		return s, nil
	}
	if len(s.bindings) == 1 {
		b := s.bindings[0]
		taken, err := providerAlreadyAssigned(db, app, b.ProviderID, id)
		if err != nil {
			return s, err
		}
		if taken || !recipientUUID.MatchString(b.ID) || !employeeOpenIDPattern.MatchString(b.ProviderID) || !directoryName.MatchString(b.Name) ||
			(s.state.ProviderKey != nil && (s.state.BindingID != b.ID || *s.state.ProviderKey != digest([]string{app, b.ProviderID}))) {
			s.view.Status = "CONFLICT"
			return s, nil
		}
		s.view.Status = "BOUND"
	} else if ready {
		s.view.Status = "NO_NUMBER"
	}
	if s.state.NumberKey != "" && s.state.NumberKey != textHash(s.view.EmployeeNumber) && s.view.BindingID != "" {
		s.view.Status = "CONFLICT"
		return s, nil
	}
	if s.view.EmployeeNumber != "" {
		var count int64
		if err := db.Model(&TrustedEmployeeNumber{}).Where("employee_number = ? AND active = ?", s.view.EmployeeNumber, true).Count(&count).Error; err != nil {
			return s, err
		}
		if count != 1 {
			s.view.Status = "CONFLICT"
			return s, nil
		}
		s.canLookup = true
		if s.view.BindingID == "" {
			s.view.Status = "UNBOUND"
		}
	}
	switch s.state.Status {
	case "REVOKED", "CONFLICT", "DISABLED":
		s.view.Status = s.state.Status
	case "NO_PERMISSION", "UNBOUND", "UNAVAILABLE":
		if s.canLookup && s.state.NumberKey == textHash(s.view.EmployeeNumber) {
			s.view.Status = s.state.Status
		}
	case "BOUND":
		if s.view.BindingID == "" {
			s.view.Status = "CONFLICT"
			s.canLookup = false
		}
	}
	return s, nil
}

func (a *App) notificationIdentityInfo(db *gorm.DB, employeeID string) (number, reason string, err error) {
	s, err := a.feishuIdentity(db, employeeID, false)
	if err != nil {
		return "", "", err
	}
	if s.view.Status == "BOUND" {
		return s.view.EmployeeNumber, "", nil
	}
	return s.view.EmployeeNumber, s.view.Status, nil
}

type employeeDirectoryLookup func(context.Context, string) (string, string)

func (a *App) lookupEmployeeNumber(ctx context.Context, number string) (string, string) {
	cfg := a.Config.TaskNotifications
	if cfg == nil || a.Vault == nil {
		return "", "UNAVAILABLE"
	}
	secret, err := a.Vault.Get(cfg.SecretRef)
	if err != nil {
		return "", "UNAVAILABLE"
	}
	client, err := feishu.NewClient(cfg.AppID, secret)
	if err != nil {
		return "", "UNAVAILABLE"
	}
	return client.LookupEmployee(ctx, number)
}

func nextFeishuBindingID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = (b[6] & 0xf) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func (a *App) resolveFeishuIdentity(tx *gorm.DB, s *feishuIdentitySnapshot, lookup employeeDirectoryLookup) error {
	if !s.canLookup {
		return nil
	}
	ctx, cancel := context.WithTimeout(tx.Statement.Context, 3*time.Second)
	defer cancel()
	openID, reason := lookup(ctx, s.view.EmployeeNumber)
	switch reason {
	case "NO_PERMISSION", "UNAVAILABLE":
		// A directory outage does not invalidate a pre-existing trusted identity.
		if s.view.Status != "BOUND" {
			s.view.Status = reason
		}
		return nil
	case "CONFLICT", "DISABLED", "UNBOUND":
		s.view.Status = reason
		return nil
	case "":
		if !employeeOpenIDPattern.MatchString(openID) {
			s.view.Status = "UNAVAILABLE"
			return nil
		}
	default:
		s.view.Status = "UNAVAILABLE"
		return nil
	}
	app := a.Config.TaskNotifications.AppID
	taken, err := providerAlreadyAssigned(tx, app, openID, s.employee.ID)
	if err != nil {
		return err
	}
	if taken || len(s.bindings) > 0 && s.bindings[0].ProviderID != openID {
		s.view.Status = "CONFLICT"
		return nil
	}
	if len(s.bindings) == 0 {
		if !directoryName.MatchString(s.employee.Name) {
			s.view.Status = "CONFLICT"
			return nil
		}
		binding := TaskNotificationRecipientBinding{ID: nextFeishuBindingID(), EmployeeID: s.employee.ID, Kind: "person", ProviderApplicationID: app, ProviderID: openID, Name: s.employee.Name, Active: true}
		if err := tx.Create(&binding).Error; err != nil {
			return err
		}
		s.view.BindingID = binding.ID
	}
	key := digest([]string{app, openID})
	s.state.ProviderKey = &key
	s.view.Status = "BOUND"
	return nil
}
