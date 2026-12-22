package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
)

const (
	taskDashboardMaxAge    = 5 * time.Minute
	taskDashboardTimeout   = 4 * time.Second
	taskDashboardClockSkew = 15 * time.Second
	taskDashboardMaxBody   = 16 << 10

	taskMetricAvailable   = "AVAILABLE"
	taskMetricPartial     = "PARTIAL"
	taskMetricUnavailable = "UNAVAILABLE"
	taskMetricStale       = "STALE"
)

type TaskDashboardConfig struct {
	P1            *TaskMetricsSourceConfig `json:"p1,omitempty"`
	P4            *TaskMetricsSourceConfig `json:"p4,omitempty"`
	MaxAgeSeconds int                      `json:"max_age_seconds,omitempty"`
}

type TaskMetricsSourceConfig struct {
	Origin        string `json:"origin"`
	BrandID       string `json:"brand_id"`
	ApplicationID string `json:"application_id"`
	SecretRef     string `json:"secret_ref"`
}

func (c Config) validateTaskDashboard() error {
	d := c.TaskDashboard
	if d == nil {
		return nil
	}
	invalid := errors.New("TASK_DASHBOARD_CONFIGURATION_INVALID")
	if d.MaxAgeSeconds < 0 || d.MaxAgeSeconds > int(taskDashboardMaxAge.Seconds()) || (d.P1 == nil && d.P4 == nil) {
		return invalid
	}
	reserved := map[string]bool{c.DatabaseSecretRef: true, c.ClientSecretRef: true}
	if c.HA != nil {
		reserved[c.HA.SigningSecretRef] = true
		reserved[c.HA.EncryptionSecretRef] = true
	}
	for _, ref := range c.UACDomainAccountKeyRefs {
		reserved[ref] = true
	}
	if c.SharedWorkload != nil {
		reserved[c.SharedWorkload.SigningKeyRef] = true
	}
	if c.AuditDashboard != nil {
		for _, ref := range c.AuditDashboard.CursorKeyRefs {
			reserved[ref] = true
		}
	}
	for _, source := range []*TaskMetricsSourceConfig{d.P1, d.P4} {
		if source == nil {
			continue
		}
		if !validID(source.BrandID) || !validID(source.ApplicationID) || !beeSecretReference.MatchString(source.SecretRef) ||
			strings.HasPrefix(source.SecretRef, "oauth-") || strings.HasPrefix(source.SecretRef, "session-") || reserved[source.SecretRef] {
			return invalid
		}
		origin, err := url.Parse(source.Origin)
		if err != nil || origin.Hostname() == "" || origin.User != nil || origin.RawQuery != "" || origin.ForceQuery ||
			origin.Fragment != "" || strings.Contains(source.Origin, "#") || (origin.EscapedPath() != "" && origin.EscapedPath() != "/") {
			return invalid
		}
		ip := net.ParseIP(origin.Hostname())
		if origin.Scheme != "https" && !(c.Mode == "test" && origin.Scheme == "http" && ip != nil && ip.IsLoopback()) {
			return invalid
		}
		reserved[source.SecretRef] = true
	}
	if d.P1 != nil && d.P4 != nil && d.P1.ApplicationID == d.P4.ApplicationID {
		return invalid
	}
	return nil
}

type taskMetricValues struct {
	CreatedTaskCount        *int64 `json:"created_task_count"`
	QueuedTaskCount         *int64 `json:"queued_task_count"`
	RunningApplicationCount *int64 `json:"running_application_count"`
}

var taskMetricKeys = [3]string{"created_task_count", "queued_task_count", "running_application_count"}

func (values *taskMetricValues) slots() [3]**int64 {
	return [3]**int64{&values.CreatedTaskCount, &values.QueuedTaskCount, &values.RunningApplicationCount}
}

type taskDashboardWindow struct {
	Date        string    `json:"date"`
	Timezone    string    `json:"timezone"`
	WindowStart time.Time `json:"window_start"`
	WindowEnd   time.Time `json:"window_end"`
}

func taskMetricWindow(at time.Time) taskDashboardWindow {
	local := at.In(auditShanghai)
	start := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, auditShanghai)
	return taskDashboardWindow{local.Format(time.DateOnly), auditShanghai.String(), start, start.AddDate(0, 0, 1)}
}

type taskMetricCoverage struct {
	Source        string            `json:"source,omitempty"`
	BrandID       string            `json:"brand_id,omitempty"`
	ApplicationID string            `json:"application_id,omitempty"`
	PlatformWide  bool              `json:"platform_wide"`
	Metrics       map[string]string `json:"metrics"`
}

func unavailableTaskMetricCoverage(module, brandID, applicationID string) taskMetricCoverage {
	return taskMetricCoverage{
		Source: module, BrandID: brandID, ApplicationID: applicationID,
		Metrics: map[string]string{
			taskMetricKeys[0]: taskMetricUnavailable, taskMetricKeys[1]: taskMetricUnavailable, taskMetricKeys[2]: taskMetricUnavailable,
		},
	}
}

type taskMetricSource struct {
	ModuleID      string             `json:"module_id"`
	Source        string             `json:"source"`
	BrandID       string             `json:"brand_id"`
	ApplicationID string             `json:"application_id"`
	AsOf          *time.Time         `json:"as_of"`
	Status        string             `json:"status"`
	Coverage      taskMetricCoverage `json:"coverage"`
	taskMetricValues
}

type taskDashboardResponse struct {
	taskDashboardWindow
	Coverage  taskMetricCoverage  `json:"coverage"`
	Totals    taskMetricValues    `json:"totals"`
	Sources   [2]taskMetricSource `json:"sources"`
	Promotion *promotionMetrics   `json:"promotion,omitempty"`
}

type taskDashboardPilot struct {
	module, source, upstreamSource, path string
	config                               *TaskMetricsSourceConfig
}

func (d *TaskDashboardConfig) pilots() [2]taskDashboardPilot {
	p1 := taskDashboardPilot{"P1", "ops-p1-data", "biore-daily-report", "/api/p1/v1/task-metrics/summary", nil}
	p4 := taskDashboardPilot{"P4", "ops-p4-review", "P4", "/api/p4/v1/task-metrics/summary", nil}
	if d != nil {
		p1.config, p4.config = d.P1, d.P4
	}
	return [2]taskDashboardPilot{p1, p4}
}

func (pilot taskDashboardPilot) unavailable() taskMetricSource {
	result := taskMetricSource{ModuleID: pilot.module, Source: pilot.source, Status: taskMetricUnavailable}
	if pilot.config != nil {
		result.BrandID, result.ApplicationID = pilot.config.BrandID, pilot.config.ApplicationID
	}
	result.Coverage = unavailableTaskMetricCoverage(result.Source, result.BrandID, result.ApplicationID)
	return result
}

func (pilot taskDashboardPilot) active(db *gorm.DB) (bool, error) {
	if pilot.config == nil {
		return false, nil
	}
	var opening BrandApplication
	err := db.Model(&BrandApplication{}).
		Joins("JOIN brands ON brands.id = brand_applications.brand_id AND brands.status = ?", "ACTIVE").
		Joins("JOIN applications ON applications.id = brand_applications.application_id AND applications.module_id = ? AND applications.active = ?", pilot.module, true).
		Where("brand_applications.brand_id = ? AND brand_applications.application_id = ? AND brand_applications.active = ?",
			pilot.config.BrandID, pilot.config.ApplicationID, true).
		Limit(1).Take(&opening).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	return err == nil, err
}

var taskDashboardHTTPClient = &http.Client{
	Timeout:       taskDashboardTimeout,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	Transport: &http.Transport{
		DialContext:            (&net.Dialer{Timeout: taskDashboardTimeout}).DialContext,
		MaxResponseHeaderBytes: 16 << 10,
		IdleConnTimeout:        30 * time.Second,
	},
}

func (a *App) fetchTaskMetricSource(ctx context.Context, pilot taskDashboardPilot) taskMetricSource {
	result := pilot.unavailable()
	cfg := pilot.config
	token, err := a.Vault.Get(cfg.SecretRef)
	if err != nil || len(token) == 0 || len(token) > 4096 || strings.ContainsAny(token, " \t\r\n") {
		return result
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSuffix(cfg.Origin, "/")+pilot.path, nil)
	if err != nil {
		return result
	}
	req.URL.RawQuery = url.Values{"brand_id": {cfg.BrandID}, "application_id": {cfg.ApplicationID}}.Encode()
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	res, err := taskDashboardHTTPClient.Do(req)
	if err != nil {
		return result
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return result
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, taskDashboardMaxBody+1))
	if err != nil || len(raw) > taskDashboardMaxBody {
		return result
	}
	return parseTaskMetricSource(raw, pilot)
}

type taskMetricSnapshot struct {
	taskDashboardWindow
	AsOf          time.Time `json:"as_of"`
	BrandID       string    `json:"brand_id"`
	ApplicationID string    `json:"application_id"`
	Coverage      struct {
		taskMetricCoverage
		PlatformWide *bool `json:"platform_wide"`
	} `json:"coverage"`
}

func parseTaskMetricSource(raw []byte, pilot taskDashboardPilot) taskMetricSource {
	unavailable := pilot.unavailable()
	var snapshot taskMetricSnapshot
	var rawFields map[string]json.RawMessage
	if !strictReceiptJSON(raw) || json.Unmarshal(raw, &snapshot) != nil || json.Unmarshal(raw, &rawFields) != nil || snapshot.AsOf.IsZero() {
		return unavailable
	}
	window := taskMetricWindow(snapshot.AsOf)
	coverage := snapshot.Coverage
	if snapshot.BrandID != pilot.config.BrandID || snapshot.ApplicationID != pilot.config.ApplicationID ||
		snapshot.Date != window.Date || snapshot.Timezone != window.Timezone ||
		!snapshot.WindowStart.Equal(window.WindowStart) || !snapshot.WindowEnd.Equal(window.WindowEnd) ||
		coverage.BrandID != snapshot.BrandID || coverage.ApplicationID != snapshot.ApplicationID ||
		(coverage.Source != pilot.upstreamSource && coverage.Source != pilot.module && coverage.Source != pilot.source) ||
		coverage.PlatformWide == nil || *coverage.PlatformWide {
		return unavailable
	}

	out := unavailable
	out.Coverage = taskMetricCoverage{
		Source: pilot.source, BrandID: out.BrandID, ApplicationID: out.ApplicationID, Metrics: make(map[string]string, len(taskMetricKeys)),
	}
	slots := out.taskMetricValues.slots()
	available := 0
	for i, key := range taskMetricKeys {
		value, ok := rawFields[key]
		if !ok {
			return unavailable
		}
		status := coverage.Metrics[key]
		switch status {
		case taskMetricAvailable:
			var count *int64
			if json.Unmarshal(value, &count) != nil || count == nil || *count < 0 || (i == 2 && *count > 1) {
				return unavailable
			}
			*slots[i] = count
			available++
		case taskMetricPartial, taskMetricUnavailable:
			if !bytes.Equal(value, []byte("null")) {
				return unavailable
			}
		default:
			return unavailable
		}
		out.Coverage.Metrics[key] = status
	}
	out.AsOf = &snapshot.AsOf
	if available == len(taskMetricKeys) {
		out.Status = taskMetricAvailable
	} else if available > 0 {
		out.Status = taskMetricPartial
	}
	return out
}

func (source taskMetricSource) fresh(at time.Time, maxAge time.Duration) taskMetricSource {
	if source.AsOf == nil {
		return source
	}
	if source.AsOf.After(at.Add(taskDashboardClockSkew)) || at.Sub(*source.AsOf) > maxAge || taskMetricWindow(*source.AsOf).Date != taskMetricWindow(at).Date {
		source.taskMetricValues = taskMetricValues{}
		source.Coverage = unavailableTaskMetricCoverage(source.Source, source.BrandID, source.ApplicationID)
		source.Status = taskMetricStale
	}
	return source
}

func (out *taskDashboardResponse) aggregate() {
	out.Coverage = unavailableTaskMetricCoverage("", "", "")
	first := out.Sources[0].taskMetricValues.slots()
	second := out.Sources[1].taskMetricValues.slots()
	for i, slot := range out.Totals.slots() {
		left, right := *first[i], *second[i]
		switch {
		case left != nil && right != nil && *left <= math.MaxInt64-*right:
			total := *left + *right
			*slot = &total
			out.Coverage.Metrics[taskMetricKeys[i]] = taskMetricAvailable
		case left != nil || right != nil || out.Sources[0].Coverage.Metrics[taskMetricKeys[i]] == taskMetricPartial ||
			out.Sources[1].Coverage.Metrics[taskMetricKeys[i]] == taskMetricPartial:
			out.Coverage.Metrics[taskMetricKeys[i]] = taskMetricPartial
		}
	}
}

func (a *App) readTaskSummary(w http.ResponseWriter, r *http.Request) {
	principal, err := a.Identity.Authenticate(a, r)
	if err != nil {
		a.error(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), taskDashboardTimeout)
	defer cancel()
	db := a.DB.WithContext(ctx)
	if err := checkPrincipalEmployee(db, principal); err != nil {
		a.error(w, err)
		return
	}
	if err := requireAdmin(db, principal); err != nil {
		a.error(w, err)
		return
	}
	includePromotion := r.URL.RawQuery == "include_promotion=true"
	if r.URL.RawQuery != "" && !includePromotion {
		a.error(w, fail("VALIDATION_ERROR", http.StatusUnprocessableEntity))
		return
	}
	settings := a.Config.TaskDashboard
	pilots := settings.pilots()
	var out taskDashboardResponse
	var active [2]bool
	for i, pilot := range pilots {
		out.Sources[i] = pilot.unavailable()
		active[i], err = pilot.active(db)
		if err != nil {
			a.error(w, err)
			return
		}
	}
	var fetch sync.WaitGroup
	for i, pilot := range pilots {
		if active[i] {
			fetch.Go(func() { out.Sources[i] = a.fetchTaskMetricSource(ctx, pilot) })
		}
	}
	if includePromotion {
		out.Promotion = a.promotionSnapshot(db)
	}
	fetch.Wait()

	// Recheck authorization before exposing a response obtained during a
	// concurrent employee deactivation, role change or application closure.
	ctx, cancelRecheck := context.WithTimeout(r.Context(), time.Second)
	defer cancelRecheck()
	db = a.DB.WithContext(ctx)
	if err := requireAdmin(db, principal); err != nil {
		a.error(w, err)
		return
	}
	at := now()
	maxAge := taskDashboardMaxAge
	if settings != nil && settings.MaxAgeSeconds != 0 {
		maxAge = time.Duration(settings.MaxAgeSeconds) * time.Second
	}
	out.taskDashboardWindow = taskMetricWindow(at)
	for i, pilot := range pilots {
		if out.Sources[i].AsOf == nil {
			continue
		}
		stillActive, err := pilot.active(db)
		if err != nil {
			a.error(w, err)
			return
		}
		if !stillActive {
			out.Sources[i] = pilot.unavailable()
			continue
		}
		out.Sources[i] = out.Sources[i].fresh(at, maxAge)
	}
	if out.Promotion != nil && (taskMetricWindow(out.Promotion.AsOf).Date != out.Date || !promotionScopeActive(db)) {
		out.Promotion = nil
	}
	if out.Promotion == nil && out.Sources[0].AsOf == nil && out.Sources[1].AsOf == nil {
		a.error(w, fail("DEPENDENCY_UNAVAILABLE", http.StatusServiceUnavailable))
		return
	}
	out.aggregate()
	a.respond(w, out)
}
