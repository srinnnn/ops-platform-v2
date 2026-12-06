package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
)

type notificationRecipient struct {
	ID   string `json:"recipient_id"`
	Name string `json:"display_name"`
}
type notificationDirectory struct {
	Reason  string                  `json:"reason,omitempty"`
	State   string                  `json:"state"`
	Items   []notificationRecipient `json:"items"`
	HasMore bool                    `json:"has_more"`
}

var recipientUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var directoryName = regexp.MustCompile(`^[\p{L}\p{N}（）()【】\[\]&＆－–— ·.’'-]{1,64}$`)

func emptyDirectory(state string) notificationDirectory {
	return notificationDirectory{State: state, Items: []notificationRecipient{}}
}

func (a *App) taskNotificationRecipients(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q) != 4 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	for _, k := range []string{"brand_id", "application_id", "kind", "q"} {
		if len(q[k]) != 1 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	brand, app, kind := q.Get("brand_id"), q.Get("application_id"), q.Get("kind")
	term := strings.ToLower(strings.TrimSpace(q.Get("q")))
	if !validID(brand) || !validID(app) || (kind != "person" && kind != "group") || !directoryName.MatchString(term) || utf8.RuneCountInString(term) < 2 || utf8.RuneCountInString(term) > 40 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	verify := func() (string, error) {
		var application Application
		if err := db.Select("module_id").Take(&application, "id=?", app).Error; err != nil {
			return "", authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
		}
		permitted, _ := a.platformTaskAccess(db, p)
		ok, err := permitted(brand, application.ModuleID, app)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fail("RESOURCE_NOT_FOUND", 404)
		}
		if err := authorizeWorkbenchUse(db, p, brand, application.ModuleID, app); err != nil {
			if isAuthorizationDenial(err) {
				return "", fail("RESOURCE_NOT_FOUND", 404)
			}
			return "", err
		}
		return application.ModuleID, nil
	}
	module, err := verify()
	if err != nil {
		return nil, err
	}
	result := emptyDirectory("NOT_CONNECTED")
	if a.Config.TaskNotifications != nil || a.Config.TaskNotificationDirectoryView {
		err = db.Transaction(func(tx *gorm.DB) error {
			var e error
			if a.Config.TaskNotifications != nil {
				result, e = a.readTaskNotificationBindings(tx, p.EmployeeID, brand, app, kind, term)
			} else {
				result, e = readNotificationDirectory(tx, p.EmployeeID, brand, module, app, kind, term)
			}
			return e
		}, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			result = emptyDirectory("UNAVAILABLE")
		}
		current, err := verify()
		if err != nil {
			return nil, err
		}
		if current != module {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: result}, nil
}

func (a *App) readTaskNotificationBindings(db *gorm.DB, employee, brand, app, kind, term string) (notificationDirectory, error) {
	var bindings []TaskNotificationRecipientBinding
	err := db.Where("employee_id = ? AND brand_id = ? AND application_id = ? AND kind = ? AND provider_application_id = ? AND active = ?", employee, brand, app, kind, a.Config.TaskNotifications.AppID, true).
		Where("LOWER(name) LIKE ?", "%"+term+"%").Order("name, id").Limit(21).Find(&bindings).Error
	if err != nil {
		return emptyDirectory("UNAVAILABLE"), err
	}
	result := emptyDirectory("AVAILABLE")
	result.HasMore = len(bindings) > 20
	if result.HasMore {
		bindings = bindings[:20]
	}
	for _, binding := range bindings {
		prefix := "ou_"
		if kind == "group" {
			prefix = "oc_"
		}
		if !recipientUUID.MatchString(binding.ID) || !directoryName.MatchString(binding.Name) || !strings.HasPrefix(binding.ProviderID, prefix) {
			return emptyDirectory("UNAVAILABLE"), errors.New("invalid task notification binding")
		}
		result.Items = append(result.Items, notificationRecipient{ID: binding.ID, Name: binding.Name})
	}
	return result, nil
}

func readNotificationDirectory(db *gorm.DB, owner, brand, module, app, kind, term string) (notificationDirectory, error) {
	missing, invalid := emptyDirectory("NOT_CONNECTED"), emptyDirectory("UNAVAILABLE")
	if db.Dialector.Name() != "postgres" {
		return invalid, errors.New("notification directories require PostgreSQL")
	}
	rows, err := db.Raw(`SELECT complete, CASE WHEN complete AND octet_length(recipients::text)<=524288 THEN recipients END,coalesce(complete AND octet_length(recipients::text)>524288,false)
	FROM public.ops_task_notification_directories WHERE employee_id=? AND brand_id=? AND module_id=? AND application_id=? AND kind=? LIMIT 2`, owner, brand, module, app, kind).Rows()
	if err != nil {
		return invalid, err
	}
	defer rows.Close()
	types, err := rows.ColumnTypes()
	if err != nil {
		return invalid, err
	}
	if types[0].DatabaseTypeName() != "BOOL" || types[1].DatabaseTypeName() != "JSONB" {
		return invalid, errors.New("invalid directory schema")
	}
	if !rows.Next() {
		return missing, rows.Err()
	}
	var oversized bool
	var complete *bool
	var raw []byte
	if err := rows.Scan(&complete, &raw, &oversized); err != nil {
		return invalid, err
	}
	if rows.Next() {
		return invalid, nil
	}
	if err := rows.Err(); err != nil {
		return invalid, err
	}
	if complete == nil {
		return invalid, nil
	}
	if !*complete {
		return missing, nil
	}
	if oversized {
		invalid.Reason = "DIRECTORY_LIMIT_EXCEEDED"
		return invalid, nil
	}
	var entries []map[string]string
	if err := json.Unmarshal(raw, &entries); err != nil || entries == nil {
		return invalid, nil
	}
	if len(entries) > 2000 {
		invalid.Reason = "DIRECTORY_LIMIT_EXCEEDED"
		return invalid, nil
	}
	result := emptyDirectory("AVAILABLE")
	seen := map[string]bool{}
	for _, entry := range entries {
		id, name := entry["recipient_id"], entry["display_name"]
		if len(entry) != 2 || !recipientUUID.MatchString(id) || seen[id] || !directoryName.MatchString(name) || strings.TrimSpace(name) != name || strings.IndexFunc(name, unicode.IsLetter) < 0 {
			return invalid, nil
		}
		seen[id] = true
		if strings.HasPrefix(strings.ToLower(name), term) {
			result.Items = append(result.Items, notificationRecipient{id, name})
		}
	}
	sort.Slice(result.Items, func(i, j int) bool {
		a, b := result.Items[i], result.Items[j]
		if a.Name == b.Name {
			return a.ID < b.ID
		}
		return a.Name < b.Name
	})
	if len(result.Items) > 20 {
		result.Items = result.Items[:20]
		result.HasMore = true
	}
	return result, nil
}
