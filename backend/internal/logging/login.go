package logging

const LoginDiagnostic Event = "login_diagnostic"

// LoginDetail contains no browser-supplied text or employee identifiers.
// Correlation is a domain-separated digest, never the OAuth state or stored lookup key.
type LoginDetail struct {
	Stage            string `json:"login_stage"`
	Reason           string `json:"login_reason"`
	Correlation      string `json:"attempt_id,omitempty"`
	AttemptAgeMS     *int64 `json:"attempt_age_ms,omitempty"`
	EmployeeResolved bool   `json:"employee_resolved"`
}

var loginReasons = map[string][]string{
	"start":    {"discovery_failed", "origin_rejected", "client_unavailable", "secret_write_failed", "attempt_write_failed", "redirect_issued"},
	"callback": {"state_missing", "state_too_long", "code_too_long", "cookie_missing", "state_unknown", "state_consumed", "state_expired", "browser_mismatch", "consume_conflict", "attempt_store_failed", "transient_unavailable", "transient_invalid", "authorization_denied", "code_missing"},
	"identity": {"discovery_failed", "client_unavailable", "code_exchange_failed", "id_token_invalid", "nonce_mismatch", "access_token_invalid", "userinfo_failed", "subject_mismatch"},
	"employee": {"lookup_failed", "mapping_disabled", "username_invalid", "username_mismatch", "registration_missing", "registration_ambiguous", "employee_missing", "employee_inactive", "registration_changed", "identity_conflict"},
	"session":  {"secret_write_failed", "session_write_failed", "audit_write_failed", "commit_unknown", "created"},
}

func (d LoginDetail) allowed() bool {
	if d.Correlation != "" && !requestID.MatchString(d.Correlation) {
		return false
	}
	for _, r := range loginReasons[d.Stage] {
		if r == d.Reason {
			return true
		}
	}
	return false
}

func (l *Logger) LogLogin(level Level, id string, d LoginDetail) error {
	return l.log(level, LoginDiagnostic, id, MaintenanceDetail{}, false, &d)
}
