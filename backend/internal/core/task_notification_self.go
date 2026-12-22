package core

import (
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
)

// Empty scope is an explicit, trusted identity mapping, never a wildcard contact.
func (a *App) readNotificationSelfBinding(db *gorm.DB, employee string) (TaskNotificationRecipientBinding, bool, error) {
	var zero TaskNotificationRecipientBinding
	if a.Config.TaskNotifications == nil {
		return zero, false, nil
	}
	s, err := a.feishuIdentity(db, employee, false)
	if err != nil {
		return zero, false, err
	}
	if s.view.Status == "BOUND" {
		return s.bindings[0], true, nil
	}
	if s.view.Status == "CONFLICT" {
		return zero, false, fail("TASK_NOTIFICATION_RECIPIENT_INVALID", 422)
	}
	return zero, false, nil
}

func (a *App) authorizeNotificationSelfTarget(db *gorm.DB, ex Execution, targetID string) error {
	actorID := ex.EmployeeID
	var actor, target Employee
	if err := authorizationLookup(db.Take(&actor, "id = ? AND status = ?", actorID, "ACTIVE").Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if actorID != targetID && (!actor.Superadmin || reviewNotificationScope(ex)) {
		if !reviewNotificationScope(ex) {
			return fail("PERMISSION_DENIED", 403)
		}
		peer := ex
		peer.EmployeeID = targetID
		if err := lockNotificationAuthorization(db, peer); err != nil {
			return err
		}
		return reviewRecipientAccess(db, ex.BrandID, mapString(ex.Envelope, "application_id"), targetID)
	}
	// Hold the recipient's active state through the provider call as well. NOWAIT
	// follows the existing send locks and avoids opposite cross-employee locks.
	return authorizationLookup(notificationAuthLock(db).Take(&target, "id = ? AND status = ?", targetID, "ACTIVE").Error, "RESOURCE_NOT_FOUND", 404)
}

type employeeRecipient struct {
	notificationRecipient
	Number string `json:"employee_number,omitempty"`
	Reason string `json:"reason,omitempty"`
}
type employeeDirectory struct {
	State   string              `json:"state"`
	Items   []employeeRecipient `json:"items"`
	HasMore bool                `json:"has_more"`
}

func (a *App) taskNotificationEmployees(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	term := strings.ToLower(strings.TrimSpace(q.Get("q")))
	if err != nil || len(q) != 3 || len(q["brand_id"]) != 1 || len(q["application_id"]) != 1 || len(q["q"]) != 1 ||
		!validID(q.Get("brand_id")) || !validID(q.Get("application_id")) || !directoryName.MatchString(term) && !trustedEmployeeNumberPattern.MatchString(term) || utf8.RuneCountInString(term) < 2 || utf8.RuneCountInString(term) > 40 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	brand, app := q.Get("brand_id"), q.Get("application_id")
	review := notificationReviewPair(brand, app)
	restricted := false
	verify := func() error {
		var actor Employee
		if err := authorizationLookup(db.Take(&actor, "id = ? AND status = ?", p.EmployeeID, "ACTIVE").Error, "PERMISSION_DENIED", 403); err != nil {
			return err
		}
		restricted = !actor.Superadmin
		if restricted && !review {
			return fail("PERMISSION_DENIED", 403)
		}
		return a.authorizeNotificationSelfScope(db, p, q.Get("brand_id"), q.Get("application_id"))
	}
	if err := verify(); err != nil {
		return nil, err
	}
	result := employeeDirectory{State: "NOT_CONNECTED", Items: []employeeRecipient{}}
	if a.Config.TaskNotifications != nil {
		mapped := db.Model(&TaskNotificationRecipientBinding{}).Select("employee_id").
			Where("brand_id = ? AND application_id = ? AND kind = ? AND provider_application_id = ? AND active = ?", "", "", "person", a.Config.TaskNotifications.AppID, true).
			Group("employee_id").Having("COUNT(*) = ?", 1)
		result.State = "AVAILABLE"
		query := db.Where("status = ?", "ACTIVE")
		pattern := "%" + strings.ReplaceAll(term, "_", "!_") + "%"
		if review {
			ok, err := hasFeishuIdentitySchema(db)
			if err != nil {
				return nil, err
			}
			if ok {
				numbers := db.Model(&TrustedEmployeeNumber{}).Select("employee_id").Where("active = ? AND verified_at > ? AND verified_at <= ? AND LOWER(employee_number) LIKE ? ESCAPE '!'", true, time.Time{}, now(), pattern)
				query = query.Where("(LOWER(name) LIKE ? ESCAPE '!' OR id IN (?))", pattern, numbers)
			} else {
				query = query.Where("LOWER(name) LIKE ? ESCAPE '!'", pattern)
			}
		} else {
			query = query.Where("LOWER(name) LIKE ? ESCAPE '!' AND id IN (?)", pattern, mapped)
		}
		for offset := 0; len(result.Items) < 21; offset += 21 {
			var employees []Employee
			if err := query.Session(&gorm.Session{}).Order("name, id").Offset(offset).Limit(21).Find(&employees).Error; err != nil {
				return nil, err
			}
			for _, employee := range employees {
				if review {
					err := reviewRecipientAccess(db, brand, app, employee.ID)
					if isAuthorizationDenial(err) {
						continue
					}
					if err != nil {
						return nil, err
					}
				}
				item, err := a.employeeRecipient(db, employee)
				if err != nil {
					return nil, err
				}
				if !review {
					item.Number = ""
				}
				if item.Reason == "DISABLED" || !review && item.ID == "" {
					continue
				}
				result.Items = append(result.Items, item)
				if len(result.Items) == 21 {
					break
				}
			}
			if len(employees) < 21 || result.State == "UNAVAILABLE" {
				break
			}
		}
		result.HasMore = len(result.Items) > 20
		if result.HasMore {
			result.Items = result.Items[:20]
		}
	}
	before := restricted
	if err := verify(); err != nil {
		return nil, err
	}
	if before != restricted {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: result}, nil
}

func (a *App) authorizeNotificationSelfScope(db *gorm.DB, p Principal, brand, app string) error {
	if p.Kind != "employee" {
		return fail("PERMISSION_DENIED", 403)
	}
	var application Application
	if err := authorizationLookup(db.Take(&application, "id = ?", app).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return err
	}
	permitted, _ := a.platformTaskAccess(db, p)
	ok, err := permitted(brand, application.ModuleID, app)
	if err != nil {
		return err
	}
	if !ok {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	return authorizeWorkbenchUse(db, p, brand, application.ModuleID, app)
}

func (a *App) taskNotificationSelf(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q) != 2 || len(q["brand_id"]) != 1 || len(q["application_id"]) != 1 ||
		!validID(q.Get("brand_id")) || !validID(q.Get("application_id")) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	brand, app := q.Get("brand_id"), q.Get("application_id")
	if err := a.authorizeNotificationSelfScope(db, p, brand, app); err != nil {
		return nil, err
	}
	result := emptyDirectory("NOT_CONNECTED")
	s, err := a.feishuIdentity(db, p.EmployeeID, false)
	if err != nil {
		return nil, err
	}
	result.Reason = s.view.Status
	if s.view.Status == "CONFLICT" {
		result.State = "UNAVAILABLE"
	}
	if s.view.Status == "BOUND" {
		result = emptyDirectory("AVAILABLE")
		result.Items = append(result.Items, notificationRecipient{ID: s.view.BindingID, Name: s.bindings[0].Name})
	}
	if err := a.authorizeNotificationSelfScope(db, p, brand, app); err != nil {
		return nil, err
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: result}, nil
}
