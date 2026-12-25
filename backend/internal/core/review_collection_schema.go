package core

import (
	"encoding/json"
	"time"
)

const reviewCollectionVersion = "p4-review-v2"

type reviewCollectionIdentity struct {
	TaskID        string `json:"task_id"`
	EmployeeID    string `json:"employee_id"`
	BrandID       string `json:"brand_id"`
	ApplicationID string `json:"application_id"`
	ShopID        string `json:"shop_id"`
	Tool          string `json:"tool"`
	Operation     string `json:"operation"`
}
type reviewCollectionCapture struct {
	State            string `json:"state"`
	Complete         *bool  `json:"complete"`
	RecordCount      *int64 `json:"recordCount"`
	FileCount        *int64 `json:"fileCount"`
	IdentitySource   string `json:"identity_source,omitempty"`
	ContextKind      string `json:"context_kind,omitempty"`
	CouponShopScope  string `json:"coupon_shop_scope,omitempty"`
	CouponBrandScope string `json:"coupon_brand_scope,omitempty"`
}
type reviewCollectionResult struct {
	Producer       string `json:"producer"`
	Complete       bool   `json:"complete"`
	Outcome        string `json:"outcome"`
	ResultSHA256   string `json:"result_sha256"`
	StandardSHA256 string `json:"standard_sha256"`
	CaptureSHA256  string `json:"capture_sha256"`
}

// A confirmed mismatch remains FAIL even when other rows are inconclusive.
func (result *reviewCollectionResult) ritualsConclusion() bool {
	return result != nil && (result.Outcome == "FAIL" ||
		result.Outcome == "PASS" && result.Complete ||
		result.Outcome == "INCOMPLETE" && !result.Complete)
}

type reviewCollectionTiming struct {
	ExecutionMs *int64 `json:"executionMs"`
	DeliveryMs  *int64 `json:"deliveryMs"`
}
type reviewCollectionPublic struct {
	ChromeCoupon        bool                     `json:"chrome_rapido_coupon,omitempty"`
	ExportConfirmed     bool                     `json:"export_confirmed,omitempty"`
	ExecutionID         string                   `json:"execution_id"`
	FileArchive         *reviewCollectionArchive `json:"file_archive"`
	Version             string                   `json:"summary_version"`
	Identity            reviewCollectionIdentity `json:"identity"`
	State               string                   `json:"state"`
	CreatedAt           *time.Time               `json:"created_at"`
	UpdatedAt           *time.Time               `json:"updated_at"`
	StandardSHA256      string                   `json:"standard_sha256"`
	CaptureSHA256       string                   `json:"capture_sha256"`
	Collection          *reviewCollectionCapture `json:"collection"`
	ReviewResult        *reviewCollectionResult  `json:"review_result"`
	Timing              reviewCollectionTiming   `json:"timing"`
	ExecutionFinishedAt *time.Time               `json:"executionFinishedAt"`
	DeliveryFinishedAt  *time.Time               `json:"deliveryFinishedAt"`
}
type reviewCollectionItem struct {
	chromeCoupon        bool                     `json:"-"`
	chromeBape          bool                     `json:"-"`
	TaskID              string                   `json:"task_id"`
	EmployeeID          string                   `json:"employee_id"`
	BrandID             string                   `json:"brand_id"`
	ApplicationID       string                   `json:"application_id"`
	Revision            int64                    `json:"revision"`
	SourceState         string                   `json:"source_state"`
	BindingState        string                   `json:"binding_state"`
	State               string                   `json:"state"`
	Operation           string                   `json:"operation"`
	ShopID              string                   `json:"shop_id"`
	Tool                string                   `json:"tool"`
	CreatedAt           *time.Time               `json:"created_at"`
	UpdatedAt           *time.Time               `json:"updated_at"`
	Collection          *reviewCollectionCapture `json:"collection"`
	ReviewResult        *reviewCollectionResult  `json:"review_result"`
	Outcome             string                   `json:"outcome"`
	Timing              reviewCollectionTiming   `json:"timing"`
	ExecutionFinishedAt *time.Time               `json:"executionFinishedAt"`
	DeliveryFinishedAt  *time.Time               `json:"deliveryFinishedAt"`
	FileArchive         *reviewCollectionArchive `json:"file_archive"`
	Trace               map[string]any           `json:"trace,omitempty"`
	ritualsCandidate    *reviewCollectionResult  `json:"-"`
	Recovery            *reviewRecoverySummary   `json:"recovery,omitempty"`
	DetailExecutionID   string                   `json:"execution_id,omitempty"`
	executionID         string
	TraceState          string `json:"trace_state"`
}

func (a *App) projectReviewCollection(row serviceTaskWorkspace, scope workspaceScope, binding *serviceTaskBinding) reviewCollectionItem {
	out := reviewCollectionItem{TaskID: row.TaskID, EmployeeID: row.EmployeeID, BrandID: scope.brand, ApplicationID: scope.app, Revision: row.Revision, SourceState: "UNKNOWN", BindingState: "NOT_BOUND", State: "UNKNOWN", Outcome: "UNKNOWN", TraceState: "NOT_CONNECTED"}
	if binding != nil {
		out.BindingState = "BOUND"
		if binding.ServiceID != scope.service || binding.ModuleID != scope.module || binding.ApplicationID != scope.app || binding.BrandID != scope.brand || binding.TaskID != row.TaskID || binding.EmployeeID != row.EmployeeID || binding.Report != scope.report {
			out.BindingState = "CONFLICT"
		} else if binding.Revoked {
			out.BindingState = "REVOKED"
		} else if binding.ExpiresAt == nil || binding.Revision < 1 {
			out.BindingState = "NOT_BOUND"
		}
	}
	var data reviewCollectionPublic
	if json.Unmarshal([]byte(row.Summary), &data) != nil || data.Version != reviewCollectionVersion {
		return out
	}
	id := data.Identity
	if registeredPilotPair(scope.brand, scope.app) {
		entry := a.registeredPilot(scope.brand, scope.app)
		if !exactPilotKeys([]byte(row.Summary), "identity") || !entry.matches(id.ShopID, id.Tool, id.Operation) || scope.service != a.Config.SharedWorkload.ServiceID || scope.module != "P4" || scope.report != "" {
			return out
		}
	} else {
		// Legacy collection-only monitoring does not enroll a pilot for dispatch.
		expectedTool := "rapido"
		if scope.app == bapeToolkitApp {
			expectedTool = "bape"
		}
		if scope.app == columbiaSITApplication {
			expectedTool = "columbia"
		}
		if id.Tool != expectedTool || scope.app == ritualsPriceAuditApp {
			return out
		}
	}
	if data.ChromeCoupon {
		if !couponScope(scope.brand, scope.app) || id.Operation != "coupon" || !ritualsTaskID.MatchString(id.TaskID) {
			return out
		}
		out.chromeCoupon = true
	}
	if data.ExportConfirmed {
		if !bapeScope(scope.brand, scope.app) || id.Operation != "price_review" || !ritualsTaskID.MatchString(id.TaskID) {
			return out
		}
		out.chromeBape = true
	}
	if scope.app == ritualsPriceAuditApp && (!ritualsTaskID.MatchString(id.TaskID) || id.Operation != "price") {
		return out
	}
	if id.TaskID != row.TaskID || id.EmployeeID != row.EmployeeID || id.BrandID != scope.brand || id.ApplicationID != scope.app || !validID(id.ShopID) || !validID(id.Tool) || !validID(id.Operation) {
		return out
	}
	out.SourceState = "AVAILABLE"
	out.FileArchive = data.FileArchive
	if validID(data.State) && !((scope.app == ritualsPriceAuditApp || out.chromeBape || out.chromeCoupon) && (data.State == "COMPLETED" || data.State == "INCOMPLETE")) {
		out.State = data.State
	}
	out.Operation, out.ShopID, out.Tool = id.Operation, id.ShopID, id.Tool
	out.CreatedAt, out.UpdatedAt = data.CreatedAt, data.UpdatedAt
	if data.Collection != nil {
		c := *data.Collection
		if c.RecordCount != nil && *c.RecordCount < 0 {
			c.RecordCount = nil
		}
		if c.FileCount != nil && *c.FileCount < 0 {
			c.FileCount = nil
		}
		if !validID(c.State) {
			c.State = "UNKNOWN"
		}
		c.IdentitySource, c.ContextKind, c.CouponShopScope, c.CouponBrandScope = "", "", "", ""
		if id.Tool == "rapido" && id.Operation == "coupon" {
			if data.Collection.IdentitySource == "COLLECTOR_OBSERVED" {
				c.IdentitySource = "COLLECTOR_OBSERVED"
			}
			if data.Collection.ContextKind == "MERCHANT_GLOBAL" {
				c.ContextKind = "MERCHANT_GLOBAL"
			}
			if data.Collection.CouponShopScope == "UNKNOWN" {
				c.CouponShopScope = "UNKNOWN"
			}
			if data.Collection.CouponBrandScope == "UNKNOWN" {
				c.CouponBrandScope = "UNKNOWN"
			}
		}
		out.Collection = &c
	}
	if out.BindingState != "BOUND" {
		return out
	}
	// The authenticated workspace scope establishes provenance; this string alone never does.
	result := data.ReviewResult
	captured := out.Collection != nil && (out.Collection.Complete != nil && *out.Collection.Complete && out.Collection.State == "COMPLETE" || out.Collection.State == "NOT_REQUIRED" && scope.app == "p4-columbia-review" && id.Tool == "columbia" && contains([]string{"fixed-price", "legacy", "fixed-price-custom", "membership", "direct"}, id.Operation))
	validConclusion := result != nil && result.Complete && contains([]string{"PASS", "FAIL", "UNKNOWN"}, result.Outcome)
	if scope.app == ritualsPriceAuditApp || out.chromeBape || out.chromeCoupon {
		conclusion := result != nil && result.ritualsConclusion()
		if out.chromeBape {
			conclusion = result != nil && (result.Complete && (result.Outcome == "PASS" || result.Outcome == "FAIL") || !result.Complete && result.Outcome == "UNKNOWN")
		}
		validConclusion = binding.ExecutionID != "" && binding.ExecutionID == data.ExecutionID && conclusion &&
			(data.State == "COMPLETED" && result.Complete || data.State == "INCOMPLETE" && !result.Complete)
	}
	if validConclusion && result.Producer == "FUNCTIONS" && captured && validSHA256(result.ResultSHA256) && validSHA256(data.StandardSHA256) && validSHA256(data.CaptureSHA256) && result.StandardSHA256 == data.StandardSHA256 && result.CaptureSHA256 == data.CaptureSHA256 {
		if scope.app == ritualsPriceAuditApp || out.chromeBape || out.chromeCoupon {
			// A Functions result can precede both the archive and device stop.
			// Keep it private until the bound execution and receipt are reconciled.
			out.ritualsCandidate = result
		} else {
			out.ReviewResult = result
			out.Outcome = result.Outcome
		}
	}
	out.Timing = data.Timing
	out.ExecutionFinishedAt, out.DeliveryFinishedAt = data.ExecutionFinishedAt, data.DeliveryFinishedAt
	if !validReviewTiming(out.Timing.ExecutionMs, out.ExecutionFinishedAt) {
		out.Timing.ExecutionMs = nil
		out.ExecutionFinishedAt = nil
	}
	if !validReviewTiming(out.Timing.DeliveryMs, out.DeliveryFinishedAt) {
		out.Timing.DeliveryMs = nil
		out.DeliveryFinishedAt = nil
	}
	return out
}
func validReviewTiming(ms *int64, end *time.Time) bool {
	return ms != nil && *ms >= 0 && *ms <= maxTimingMilliseconds && end != nil && !end.After(now())
}
