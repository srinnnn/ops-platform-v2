package core

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

const receiptDigestVersion = 1

type receiptRoute struct {
	operationType string
	scope         string
	pathParams    []string
}

var receiptRoutes = map[string]receiptRoute{
	"POST /api/core/v1/me/device-bindings/approvals":                             {"employee-device.approve", "employee-device.approve", nil},
	"POST /api/core/v1/me/platform-validation/tasks":                             {"platform-validation.task.create", "platform-validation.submit", nil},
	"POST /api/core/v1/me/platform-validation/tasks/{execution_id}/confirmation": {"platform-validation.task.confirm", "platform-validation.confirm", []string{"execution_id"}},
	"PUT /api/core/v1/me/executions/{execution_id}/display-name":                 {"execution.display-name.update", "execution-display-name:update", []string{"execution_id"}},
	"POST /api/core/v1/me/executions/{execution_id}/notifications/retry":         {"task-notification.retry", "task-notification:retry", []string{"execution_id"}},
	"POST /api/core/v1/me/executions/{execution_id}/notifications":               {"task-notification.create", "task-notification:create", []string{"execution_id"}},
	"POST /api/core/v1/me/executions/{execution_id}/notifications/cancellations": {"task-notification.cancel", "task-notification:cancel", []string{"execution_id"}},
	"POST /api/core/v1/employees/{employee_id}/feishu-identity/recheck":          {"employee.feishu.recheck", "employee:feishu:recheck", []string{"employee_id"}},
	"POST /api/core/v1/employees/{employee_id}/feishu-identity/revoke":           {"employee.feishu.revoke", "employee:feishu:revoke", []string{"employee_id"}},
	"POST /api/core/v1/employees":                                                {"employee.create", "employees:create", nil},
	"PATCH /api/core/v1/employees/{employee_id}":                                 {"employee.update", "employee:update", []string{"employee_id"}},
	"PUT /api/core/v1/employees/{employee_id}/superadmin":                        {"employee.superadmin.update", "employee:superadmin", []string{"employee_id"}},
	"POST /api/core/v1/brands":                                                   {"brand.create", "brands:create", nil},
	"PATCH /api/core/v1/brands/{brand_id}":                                       {"brand.update", "brand:update", []string{"brand_id"}},
	"POST /api/core/v1/applications":                                             {"application.create", "applications:create", nil},
	"PATCH /api/core/v1/applications/{application_id}":                           {"application.update", "application:update", []string{"application_id"}},
	"POST /api/core/v1/roles":                                                    {"role.create", "roles:create", nil},
	"PATCH /api/core/v1/roles/{role_id}":                                         {"role.update", "role:update", []string{"role_id"}},
	"POST /api/core/v1/employees/{employee_id}/grants":                           {"employee.grant.create", "grants", []string{"employee_id"}},
	"POST /api/core/v1/employees/{employee_id}/grants/{grant_id}/revoke":         {"employee.grant.revoke", "grant:revoke", []string{"employee_id", "grant_id"}},
	"POST /api/core/v1/files":                                                    {"file.upload", "file.upload", nil},
}

func receiptRouteFor(pattern string) (receiptRoute, bool) {
	route, ok := receiptRoutes[pattern]
	return route, ok
}

type receiptRequest struct {
	OperationID, OperationIDHash, IdempotencyKey, IdempotencyKeyHash string
	RequestHash, ScopeHash, OperationType, OldScope, EmployeeID      string
	BrandID, ModuleID, ApplicationID, TargetEmployeeID, GrantID      string
	ExpectedRevision                                                 int64
	BrandEpoch                                                       *int64
	SelfDisable                                                      bool
	Payload                                                          map[string]any
	method, template                                                 string
	scopeParts                                                       []string
	RawBody                                                          []byte
	pathParams, preconditions                                        map[string]any
}

var receiptUUID = regexp.MustCompile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

func normalizeReceiptOperationID(value string) (string, bool) {
	if !receiptUUID.MatchString(value) {
		return "", false
	}
	return strings.ToLower(value), true
}

func receiptOperationHash(operationID string) string {
	return textHash(string(appendReceiptJCS(nil, []any{"ops-core:receipt:operation-id:v1", operationID})))
}

func receiptRequestHeaders(r *http.Request, employeeID string, route receiptRoute) (*receiptRequest, error) {
	operations := r.Header.Values("Operation-Id")
	if len(operations) == 0 {
		return nil, fail("OPERATION_ID_REQUIRED", 422)
	}
	if len(operations) != 1 {
		return nil, fail("INVALID_OPERATION_ID", 422)
	}
	id, valid := normalizeReceiptOperationID(operations[0])
	if !valid {
		return nil, fail("INVALID_OPERATION_ID", 422)
	}
	keys := r.Header.Values("Idempotency-Key")
	if len(keys) != 1 || !validID(keys[0]) {
		return nil, fail("IDEMPOTENCY_KEY_REQUIRED", 422)
	}
	if r.URL.RawQuery != "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	method, template, _ := strings.Cut(r.Pattern, " ")
	params := make(map[string]any, len(route.pathParams))
	for _, name := range route.pathParams {
		value := r.PathValue(name)
		if !validID(value) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		params[name] = value
	}
	return &receiptRequest{
		OperationID: id, OperationIDHash: receiptOperationHash(id), IdempotencyKey: keys[0],
		OperationType: route.operationType, EmployeeID: employeeID, method: method, template: template,
		pathParams: params, preconditions: make(map[string]any), scopeParts: []string{},
	}, nil
}

func operationReceiptInput(r *http.Request, employeeID string) (*receiptRequest, error) {
	route, ok := receiptRouteFor(r.Pattern)
	if !ok || route.operationType == "file.upload" {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	input, err := receiptRequestHeaders(r, employeeID, route)
	if err != nil {
		return nil, err
	}
	if r.Body == nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	const maxJSONBytes = 11 << 20
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBytes+1))
	if err != nil || len(raw) > maxJSONBytes || !strictReceiptJSON(raw) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	input.RawBody = raw
	dto := receiptDTO(route.operationType)
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var fields map[string]any
	if d.Decode(&fields) != nil || fields == nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	input.Payload, err = normalizeReceiptFields(fields, reflect.TypeOf(dto).Elem())
	if err != nil {
		return nil, err
	}
	input.restoreBody(r)
	if err := decode(r, dto); err != nil {
		return nil, err
	}
	input.restoreBody(r)
	if err := input.validateDTO(dto); err != nil {
		return nil, err
	}
	input.OldScope = route.scope
	input.TargetEmployeeID = r.PathValue("employee_id")
	input.GrantID = r.PathValue("grant_id")
	switch input.OperationType {
	case "employee-device.approve":
		input.scopeParts = []string{input.Payload["code_challenge"].(string)}
	case "platform-validation.task.create":
		input.scopeParts = []string{input.Payload["task_id"].(string)}
	case "platform-validation.task.confirm":
		input.scopeParts = []string{r.PathValue("execution_id")}
	case "task-notification.create", "task-notification.retry", "task-notification.cancel", "execution.display-name.update":
		input.scopeParts = []string{r.PathValue("execution_id")}
	case "employee.update", "employee.superadmin.update", "employee.feishu.recheck", "employee.feishu.revoke":
		input.scopeParts = []string{input.TargetEmployeeID}
	case "brand.update":
		input.BrandID = r.PathValue("brand_id")
		input.scopeParts = []string{input.BrandID}
	case "application.update":
		input.ApplicationID = r.PathValue("application_id")
		input.scopeParts = []string{input.ApplicationID}
	case "role.update":
		input.scopeParts = []string{r.PathValue("role_id")}
	case "employee.grant.create":
		input.scopeParts = []string{input.TargetEmployeeID, input.BrandID}
	case "employee.grant.revoke":
		input.scopeParts = []string{input.GrantID}
	}
	input.SelfDisable = input.OperationType == "employee.update" &&
		input.TargetEmployeeID == employeeID && input.Payload["status"] == "INACTIVE"

	if input.ExpectedRevision != 0 {
		delete(input.Payload, "expected_revision")
		input.preconditions["expected_revision"] = strconv.FormatInt(input.ExpectedRevision, 10)
	} else if input.OperationType == "role.create" && input.Payload["expected_revision"] != nil {
		delete(input.Payload, "expected_revision")
	}
	input.hashScope()
	if input.OperationType == "employee.grant.create" {
		input.OldScope = ""
		return input, nil
	}
	if len(input.scopeParts) > 0 {
		input.OldScope += ":" + input.scopeParts[0]
	}
	input.hashRequest()
	return input, nil
}

func receiptDTO(operationType string) any {
	switch operationType {
	case "employee-device.approve":
		return &employeeDeviceApproval{}
	case "platform-validation.task.create":
		return &platformValidationCreate{}
	case "platform-validation.task.confirm":
		return &platformValidationConfirm{}
	case "execution.display-name.update":
		return &executionDisplayNameInput{}
	case "task-notification.create":
		return &taskNotificationInput{}
	case "task-notification.retry":
		return &retryNotificationInput{}
	case "task-notification.cancel":
		return &taskNotificationCancel{}
	case "employee.feishu.recheck", "employee.feishu.revoke":
		return &feishuIdentityInput{}
	case "employee.create":
		return &mgNamed{}
	case "employee.update":
		return &mgPatch{}
	case "employee.superadmin.update":
		return &mgSuper{}
	case "brand.create":
		return &brandCreateRequest{}
	case "brand.update":
		return &brandPatchRequest{}
	case "application.create":
		return &mgAppCreate{}
	case "application.update":
		return &mgAppPatch{}
	case "role.create", "role.update":
		return &mgRole{}
	case "employee.grant.create":
		return &mgGrant{}
	case "employee.grant.revoke":
		return &mgRevoke{}
	}
	panic("receipt route missing request DTO")
}

func (i *receiptRequest) validateDTO(dto any) error {
	invalid := fail("VALIDATION_ERROR", 422)
	switch b := dto.(type) {
	case *employeeDeviceApproval:
		if !validReviewSessionProof(b.Challenge) || !validEmployeeDeviceName(b.DeviceName) {
			return invalid
		}
	case *platformValidationCreate:
		if !validID(b.TaskID) || !checkName(b.DisplayName) || (b.RunAt != nil && b.RunAt.IsZero()) {
			return invalid
		}
		// Hash the same instant identically across equivalent RFC3339 offsets.
		if b.RunAt != nil {
			i.Payload["run_at"] = b.RunAt.UTC().Truncate(time.Microsecond).Format(time.RFC3339Nano)
		}
		if b.Notification != nil {
			if !recipientUUID.MatchString(b.Notification.RecipientID) || (b.Notification.RemindAt != nil && b.Notification.RemindAt.IsZero()) {
				return invalid
			}
			pref := map[string]any{"recipient_id": b.Notification.RecipientID}
			if b.Notification.RemindAt != nil {
				pref["remind_at"] = b.Notification.RemindAt.UTC().Format(time.RFC3339Nano)
			}
			i.Payload["notification"] = pref
		}
	case *platformValidationConfirm:
		if b.ExpectedRevision < 1 {
			return invalid
		}
		i.ExpectedRevision = b.ExpectedRevision
	case *executionDisplayNameInput:
		value, err := normalizeExecutionDisplayName(b.DisplayName)
		if err != nil {
			return err
		}
		b.DisplayName = value
		i.Payload["display_name"] = value
	case *taskNotificationInput:
		if !recipientUUID.MatchString(b.RecipientID) || (b.RemindAt != nil && b.RemindAt.IsZero()) {
			return invalid
		}
	case *retryNotificationInput:
		if !validID(b.ID) || b.Expected < 1 {
			return invalid
		}
		i.ExpectedRevision = b.Expected
	case *taskNotificationCancel:
	case *feishuIdentityInput:
		if !b.valid(i.OperationType == "employee.feishu.revoke") {
			return invalid
		}
		i.ExpectedRevision = b.Expected
	case *mgNamed:
		if !checkName(b.Name) {
			return invalid
		}
	case *mgPatch:
		i.ExpectedRevision = b.Expected
		if !b.valid() {
			return invalid
		}
	case *mgSuper:
		i.ExpectedRevision = b.Expected
		if b.Enabled == nil || b.Expected < 1 || !mgReason(b.Reason) {
			return invalid
		}
	case *brandCreateRequest:
		name, err := brandDisplay(b.Name, b.DisplayName)
		if err != nil {
			return err
		}
		row := Brand{Name: name, OfficialName: b.OfficialName, VerificationStatus: b.VerificationStatus}
		if row.VerificationStatus == "" {
			row.VerificationStatus = "PENDING"
		}
		if b.Aliases != nil && (json.Unmarshal(b.Aliases, &row.Aliases) != nil || row.Aliases == nil) {
			return invalid
		}
		if _, err := brandClaims(row); err != nil {
			return err
		}
	case *brandPatchRequest:
		i.ExpectedRevision = b.Expected
		if b.Expected < 1 || !mgReason(b.Reason) || (b.Name == nil && b.DisplayName == nil && b.Status == nil &&
			b.BrandStatus == nil && b.OfficialName == nil && b.Aliases == nil && b.VerificationStatus == nil) {
			return invalid
		}
		if b.Name != nil || b.DisplayName != nil {
			name, err := brandDisplay(b.Name, b.DisplayName)
			if err != nil || !brandText(name) {
				return invalid
			}
		}
		status := b.Status
		if status == nil {
			status = b.BrandStatus
		}
		if status != nil {
			if _, err := brandInternalStatus(*status); err != nil {
				return err
			}
		}
		if b.OfficialName != nil {
			var value *string
			if json.Unmarshal(b.OfficialName, &value) != nil || (value != nil && !brandText(*value)) {
				return invalid
			}
		}
		if b.Aliases != nil {
			var aliases []string
			if json.Unmarshal(b.Aliases, &aliases) != nil || aliases == nil || len(aliases) > 50 {
				return invalid
			}
			seen := make(map[string]bool, len(aliases))
			for _, alias := range aliases {
				key := brandKey(alias)
				if !brandText(alias) || seen[key] {
					return invalid
				}
				seen[key] = true
			}
		}
		if b.VerificationStatus != nil && *b.VerificationStatus != "" && *b.VerificationStatus != "PENDING" && *b.VerificationStatus != "VERIFIED" {
			return invalid
		}
	case *mgAppCreate:
		i.ApplicationID, i.ModuleID = b.ID, b.Module
		if !validID(b.ID) || !checkModule(b.Module) || !checkName(b.Name) || !mgActions(b.Actions) {
			return invalid
		}
	case *mgAppPatch:
		i.ExpectedRevision = b.Expected
		if b.Expected < 1 || !mgReason(b.Reason) || (b.Name == nil && b.Active == nil && b.Actions == nil) ||
			(b.Name != nil && !checkName(*b.Name)) || (b.Actions != nil && !mgActions(b.Actions)) {
			return invalid
		}
	case *mgRole:
		i.ExpectedRevision = b.Expected
		if !checkName(b.Name) || (i.OperationType == "role.create" && (b.Expected != 0 || b.Reason != "")) ||
			(i.OperationType == "role.update" && (b.Expected < 1 || !mgReason(b.Reason))) ||
			len(b.Permissions) < 1 || len(b.Permissions) > 500 {
			return invalid
		}
		seen := make(map[Permission]bool, len(b.Permissions))
		for _, permission := range b.Permissions {
			if !checkModule(permission.ModuleID) || !validID(permission.ApplicationID) || !validID(permission.Action) || seen[permission] {
				return invalid
			}
			seen[permission] = true
		}
	case *mgGrant:
		i.BrandID, i.ModuleID, i.ApplicationID, i.ExpectedRevision = b.Brand, b.Module, b.Application, b.Expected
		if !validID(b.Brand) || !validID(b.Application) || !checkModule(b.Module) || b.Expected < 1 || !mgReason(b.Reason) ||
			(b.Role == nil) == (len(b.Actions) == 0) || (len(b.Actions) > 0 && !mgActions(b.Actions)) ||
			(b.Role != nil && !validID(*b.Role)) {
			return invalid
		}
		if b.Starts != nil {
			i.Payload["starts_at"] = b.Starts.UTC().Format(time.RFC3339Nano)
		}
		if b.Expires != nil {
			i.Payload["expires_at"] = b.Expires.UTC().Format(time.RFC3339Nano)
		}
	case *mgRevoke:
		i.BrandID, i.ExpectedRevision = b.Brand, b.Expected
		if !validID(b.Brand) || b.Expected < 1 || !mgReason(b.Reason) {
			return invalid
		}
	}
	return nil
}

func operationReceiptUploadInput(r *http.Request, employeeID string, fields map[string]string, filename string) (*receiptRequest, error) {
	route := receiptRoutes["POST /api/core/v1/files"]
	input, err := receiptRequestHeaders(r, employeeID, route)
	if err != nil {
		return nil, err
	}
	input.BrandID, input.ModuleID, input.ApplicationID = fields["brand_id"], fields["module_id"], fields["application_id"]
	input.scopeParts = []string{input.BrandID}
	input.OldScope = route.scope + ":" + input.BrandID
	input.Payload = map[string]any{"name": filename}
	for key, value := range fields {
		if key == "previous_file_id" {
			if value != "" {
				input.preconditions[key] = value
			}
		} else {
			input.Payload[key] = value
		}
	}
	input.hashScope()
	return input, nil
}

func (i *receiptRequest) bindUpload(size int64, sha256 string) {
	i.Payload["size"] = strconv.FormatInt(size, 10)
	i.Payload["sha256"] = sha256
	i.hashRequest()
}

func (i *receiptRequest) bindBrandEpoch(epoch int64) {
	i.BrandEpoch = &epoch
	value := strconv.FormatInt(epoch, 10)
	i.preconditions["brand_epoch"] = value
	i.OldScope = "grants:" + i.TargetEmployeeID + ":" + value
	i.hashRequest()
}

func (i *receiptRequest) restoreBody(r *http.Request) {
	r.Body = io.NopCloser(bytes.NewReader(i.RawBody))
}

func (i *receiptRequest) hashScope() {
	i.ScopeHash = textHash(string(appendReceiptJCS(nil, i.scopeParts)))
	key := []any{"ops-core:receipt:idempotency-key:v1", i.EmployeeID, i.OperationType, i.scopeParts, i.IdempotencyKey}
	i.IdempotencyKeyHash = textHash(string(appendReceiptJCS(nil, key)))
}

func (i *receiptRequest) canonicalBinding() []byte {
	binding := []any{"ops-core:receipt:request:v1", i.EmployeeID, i.OperationType, i.scopeParts,
		i.method, i.template, i.pathParams, map[string]any{}, i.Payload, i.preconditions}
	return appendReceiptJCS(nil, binding)
}

func (i *receiptRequest) hashRequest() {
	i.RequestHash = textHash(string(i.canonicalBinding()))
}

// Normalize the names accepted by encoding/json. Distinct case variants and
// legacy aliases that map to the same field cannot overwrite one another.
func normalizeReceiptFields(fields map[string]any, schema reflect.Type) (map[string]any, error) {
	normalized := make(map[string]any, len(fields))
	for key, value := range fields {
		var name string
		for n := range schema.NumField() {
			tag, _, _ := strings.Cut(schema.Field(n).Tag.Get("json"), ",")
			if strings.EqualFold(key, tag) {
				name = tag
				break
			}
		}
		if name == "" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if schema == reflect.TypeFor[brandCreateRequest]() || schema == reflect.TypeFor[brandPatchRequest]() {
			switch name {
			case "name":
				name = "display_name"
			case "status":
				name = "brand_status"
			}
		}
		if _, duplicate := normalized[name]; duplicate {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if name == "permissions" {
			if permissions, ok := value.([]any); ok {
				for n, permission := range permissions {
					if object, ok := permission.(map[string]any); ok {
						item, err := normalizeReceiptFields(object, reflect.TypeFor[Permission]())
						if err != nil {
							return nil, err
						}
						permissions[n] = item
					}
				}
			}
		}
		if schema == reflect.TypeFor[platformValidationCreate]() && name == "notification" {
			if object, ok := value.(map[string]any); ok {
				item, err := normalizeReceiptFields(object, reflect.TypeFor[validationNotificationInput]())
				if err != nil {
					return nil, err
				}
				value = item
			}
		}
		normalized[name] = value
	}
	return normalized, nil
}

// json.Valid proves the grammar and bounds nesting before the scanner checks
// escaped Unicode and duplicate keys. Nothing is decoded into a DTO until the
// original bytes have passed all three checks.
func strictReceiptJSON(raw []byte) bool {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return false
	}
	scan := receiptJSONScan{raw: raw}
	return scan.value()
}

type receiptJSONScan struct {
	raw []byte
	pos int
}

func (s *receiptJSONScan) skipSpace() {
	for s.pos < len(s.raw) && strings.ContainsRune(" \t\r\n", rune(s.raw[s.pos])) {
		s.pos++
	}
}

func (s *receiptJSONScan) value() bool {
	s.skipSpace()
	switch s.raw[s.pos] {
	case '{':
		s.pos++
		seen := map[string]bool{}
		s.skipSpace()
		for s.raw[s.pos] != '}' {
			key, ok := s.readString()
			if !ok || seen[key] {
				return false
			}
			seen[key] = true
			s.skipSpace()
			s.pos++ // ':'
			if !s.value() {
				return false
			}
			s.skipSpace()
			if s.raw[s.pos] != ',' {
				break
			}
			s.pos++
			s.skipSpace()
		}
		s.pos++
	case '[':
		s.pos++
		s.skipSpace()
		for s.raw[s.pos] != ']' {
			if !s.value() {
				return false
			}
			s.skipSpace()
			if s.raw[s.pos] != ',' {
				break
			}
			s.pos++
		}
		s.pos++
	case '"':
		_, ok := s.readString()
		return ok
	default:
		for s.pos < len(s.raw) && !strings.ContainsRune(" \t\r\n,]}", rune(s.raw[s.pos])) {
			s.pos++
		}
	}
	return true
}

func (s *receiptJSONScan) readString() (string, bool) {
	s.pos++
	var value strings.Builder
	for {
		b := s.raw[s.pos]
		s.pos++
		switch b {
		case '"':
			return value.String(), true
		case '\\':
			escape := s.raw[s.pos]
			s.pos++
			switch escape {
			case 'u':
				code := s.readHexRune()
				if code >= 0xd800 && code <= 0xdbff {
					if len(s.raw)-s.pos < 6 || s.raw[s.pos] != '\\' || s.raw[s.pos+1] != 'u' {
						return "", false
					}
					s.pos += 2
					low := s.readHexRune()
					if low < 0xdc00 || low > 0xdfff {
						return "", false
					}
					code = utf16.DecodeRune(code, low)
				} else if code >= 0xdc00 && code <= 0xdfff {
					return "", false
				}
				value.WriteRune(code)
			case 'b':
				value.WriteByte('\b')
			case 'f':
				value.WriteByte('\f')
			case 'n':
				value.WriteByte('\n')
			case 'r':
				value.WriteByte('\r')
			case 't':
				value.WriteByte('\t')
			default:
				value.WriteByte(escape)
			}
		default:
			value.WriteByte(b)
		}
	}
}

func (s *receiptJSONScan) readHexRune() rune {
	code, _ := strconv.ParseUint(string(s.raw[s.pos:s.pos+4]), 16, 16)
	s.pos += 4
	return rune(code)
}

// Receipt binding uses only the JCS subset allowed by the contract: object,
// array, string, boolean and null. Validated integers have already been
// projected to decimal strings.
func appendReceiptJCS(dst []byte, value any) []byte {
	switch item := value.(type) {
	case nil:
		return append(dst, "null"...)
	case string:
		return appendReceiptString(dst, item)
	case bool:
		return strconv.AppendBool(dst, item)
	case []string:
		dst = append(dst, '[')
		for index, child := range item {
			if index > 0 {
				dst = append(dst, ',')
			}
			dst = appendReceiptString(dst, child)
		}
		return append(dst, ']')
	case []any:
		dst = append(dst, '[')
		for index, child := range item {
			if index > 0 {
				dst = append(dst, ',')
			}
			dst = appendReceiptJCS(dst, child)
		}
		return append(dst, ']')
	case map[string]any:
		keys := make([]string, 0, len(item))
		for key := range item {
			keys = append(keys, key)
		}
		slices.SortFunc(keys, func(a, b string) int {
			return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
		})
		dst = append(dst, '{')
		for index, key := range keys {
			if index > 0 {
				dst = append(dst, ',')
			}
			dst = appendReceiptString(dst, key)
			dst = append(dst, ':')
			dst = appendReceiptJCS(dst, item[key])
		}
		return append(dst, '}')
	default:
		panic("noncanonical receipt binding value")
	}
}

func appendReceiptString(dst []byte, value string) []byte {
	const hex = "0123456789abcdef"
	dst = append(dst, '"')
	for n := 0; n < len(value); n++ {
		b := value[n]
		switch b {
		case '\\', '"':
			dst = append(dst, '\\', b)
		case '\b':
			dst = append(dst, '\\', 'b')
		case '\f':
			dst = append(dst, '\\', 'f')
		case '\n':
			dst = append(dst, '\\', 'n')
		case '\r':
			dst = append(dst, '\\', 'r')
		case '\t':
			dst = append(dst, '\\', 't')
		default:
			if b < 0x20 {
				dst = append(dst, '\\', 'u', '0', '0', hex[b>>4], hex[b&15])
			} else {
				dst = append(dst, b)
			}
		}
	}
	return append(dst, '"')
}
