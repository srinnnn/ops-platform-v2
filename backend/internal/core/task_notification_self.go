package core

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
)

// Empty scope is an explicit, trusted identity mapping, never a wildcard contact.
func (a *App) readNotificationSelfBinding(db *gorm.DB, employee string) (TaskNotificationRecipientBinding, bool, error) {
	var zero TaskNotificationRecipientBinding
	if a.Config.TaskNotifications == nil {
		return zero, false, nil
	}
	var target Employee
	if err := db.Take(&target, "id = ? AND status = ?", employee, "ACTIVE").Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return zero, false, nil
		}
		return zero, false, err
	}
	var rows []TaskNotificationRecipientBinding
	if err := db.Where("employee_id = ? AND brand_id = ? AND application_id = ? AND kind = ? AND provider_application_id = ? AND active = ?",
		employee, "", "", "person", a.Config.TaskNotifications.AppID, true).Limit(2).Find(&rows).Error; err != nil {
		return zero, false, err
	}
	if len(rows) == 0 {
		return zero, false, nil
	}
	if len(rows) != 1 || !recipientUUID.MatchString(rows[0].ID) || !directoryName.MatchString(rows[0].Name) ||
		!strings.HasPrefix(rows[0].ProviderID, "ou_") || len(rows[0].ProviderID) < 5 {
		return zero, false, fail("TASK_NOTIFICATION_RECIPIENT_INVALID", 422)
	}
	return rows[0], true, nil
}

func authorizeNotificationSelfTarget(db *gorm.DB, ex Execution, targetID string) error {
	actorID := ex.EmployeeID
	var actor, target Employee
	if err := authorizationLookup(db.Take(&actor, "id = ? AND status = ?", actorID, "ACTIVE").Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if actorID != targetID && !actor.Superadmin {
		if !reviewNotificationScope(ex) {
			return fail("PERMISSION_DENIED", 403)
		}
		peer := ex
		peer.EmployeeID = targetID
		if err := lockNotificationAuthorization(db, peer); err != nil {
			return err
		}
		return reviewRecipientAccess(db, ex.BrandID, targetID)
	}
	// Hold the recipient's active state through the provider call as well. NOWAIT
	// follows the existing send locks and avoids opposite cross-employee locks.
	return authorizationLookup(notificationAuthLock(db).Take(&target, "id = ? AND status = ?", targetID, "ACTIVE").Error, "RESOURCE_NOT_FOUND", 404)
}

func (a *App) taskNotificationEmployees(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	term := strings.ToLower(strings.TrimSpace(q.Get("q")))
	if err != nil || len(q) != 3 || len(q["brand_id"]) != 1 || len(q["application_id"]) != 1 || len(q["q"]) != 1 ||
		!validID(q.Get("brand_id")) || !validID(q.Get("application_id")) || !directoryName.MatchString(term) || utf8.RuneCountInString(term) < 2 || utf8.RuneCountInString(term) > 40 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	restricted := false
	verify := func() error {
		var actor Employee
		if err := authorizationLookup(db.Take(&actor, "id = ? AND status = ?", p.EmployeeID, "ACTIVE").Error, "PERMISSION_DENIED", 403); err != nil {
			return err
		}
		restricted = !actor.Superadmin
		if restricted && !anfActivityScope(q.Get("brand_id"), q.Get("application_id")) {
			return fail("PERMISSION_DENIED", 403)
		}
		return a.authorizeNotificationSelfScope(db, p, q.Get("brand_id"), q.Get("application_id"))
	}
	if err := verify(); err != nil {
		return nil, err
	}
	result := emptyDirectory("NOT_CONNECTED")
	if a.Config.TaskNotifications != nil {
		mapped := db.Model(&TaskNotificationRecipientBinding{}).Select("employee_id").
			Where("brand_id = ? AND application_id = ? AND kind = ? AND provider_application_id = ? AND active = ?", "", "", "person", a.Config.TaskNotifications.AppID, true).
			Group("employee_id").Having("COUNT(*) = ?", 1)
		result = emptyDirectory("AVAILABLE")
		for offset := 0; len(result.Items) < 21; offset += 21 {
			var employees []Employee
			if err := db.Where("status = ? AND LOWER(name) LIKE ? AND id IN (?)", "ACTIVE", "%"+term+"%", mapped).Order("name, id").Offset(offset).Limit(21).Find(&employees).Error; err != nil {
				return nil, err
			}
			for _, employee := range employees {
				if restricted {
					err := reviewRecipientAccess(db, q.Get("brand_id"), employee.ID)
					if isAuthorizationDenial(err) {
						continue
					}
					if err != nil {
						return nil, err
					}
				}
				binding, found, err := a.readNotificationSelfBinding(db, employee.ID)
				if err != nil || !found {
					result = emptyDirectory("UNAVAILABLE")
					break
				}
				result.Items = append(result.Items, notificationRecipient{ID: binding.ID, Name: employee.Name})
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
	binding, found, err := a.readNotificationSelfBinding(db, p.EmployeeID)
	if err != nil {
		result = emptyDirectory("UNAVAILABLE")
	} else if found {
		result = emptyDirectory("AVAILABLE")
		result.Items = append(result.Items, notificationRecipient{ID: binding.ID, Name: binding.Name})
	}
	if err := a.authorizeNotificationSelfScope(db, p, brand, app); err != nil {
		return nil, err
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: result}, nil
}
