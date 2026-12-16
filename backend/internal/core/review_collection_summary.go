package core

// Keep business findings separate from technical execution or collection failures.
// A task may carry both. Count the union once in the exception total.
type reviewFacts struct {
	state, outcome, collection, archive string
	result                              bool
	complete                            *bool
}

func (f reviewFacts) matches(filter string) bool {
	technical := []string{"FAILED", "INCOMPLETE", "AUTH_EXPIRED", "EXPIRED", "BLOCKED"}
	switch filter {
	case "":
		return true
	case "technical_failure":
		return contains(technical, f.state) || contains(technical, f.collection)
	case "business_difference":
		return f.outcome == "FAIL"
	case "true":
		return f.matches("technical_failure") || f.matches("business_difference") || f.result && f.outcome == "UNKNOWN"
	}
	return false
}

func registeredFacts(row reviewCollectionItem) reviewFacts {
	f := reviewFacts{state: row.State, outcome: row.Outcome, result: row.ReviewResult != nil}
	if row.Collection != nil {
		f.collection = row.Collection.State
		f.complete = row.Collection.Complete
	}
	if row.FileArchive != nil {
		f.archive = row.FileArchive.State
	}
	return f
}

func afFacts(row map[string]any) reviewFacts {
	collection, _ := row["collection"].(map[string]any)
	result, _ := row["review_result"].(map[string]any)
	archive, _ := row["file_archive"].(map[string]any)
	f := reviewFacts{state: mapString(row, "state"), outcome: mapString(row, "review_outcome"), collection: mapString(collection, "state"), result: result["source_state"] == "AVAILABLE", archive: mapString(archive, "state")}
	if collection["source_state"] == "AVAILABLE" {
		products, _ := collection["products"].(map[string]any)
		activities, _ := collection["activities"].(map[string]any)
		complete := f.collection == "COMPLETED" && products["complete"] == true && activities["complete"] == true
		if complete || f.collection == "INCOMPLETE" || f.collection == "FAILED" {
			f.complete = &complete
		}
	}
	return f
}

type reviewTotals struct {
	states, outcomes                   map[string]int
	total, results                     int
	complete, incomplete               int
	exceptions, technical, differences int
	verified, pending                  int
}

func newReviewTotals() reviewTotals {
	return reviewTotals{states: map[string]int{}, outcomes: map[string]int{"PASS": 0, "FAIL": 0, "UNKNOWN": 0}}
}

func (s *reviewTotals) add(f reviewFacts) {
	s.total++
	s.states[f.state]++
	s.outcomes[f.outcome]++
	if f.result {
		s.results++
	}
	if f.complete != nil {
		if *f.complete {
			s.complete++
		} else {
			s.incomplete++
		}
	}
	switch f.archive {
	case "VERIFIED":
		s.verified++
	case "PENDING":
		s.pending++
	}
	if f.matches("true") {
		s.exceptions++
	}
	if f.matches("technical_failure") {
		s.technical++
	}
	if f.matches("business_difference") {
		s.differences++
	}
}

func (s reviewTotals) body(state, basis string) map[string]any {
	body := map[string]any{
		"total": s.total, "states": s.states, "outcomes": s.outcomes, "result_count": s.results,
		"collection_complete": s.complete, "collection_incomplete": s.incomplete, "collection_unknown": s.total - s.complete - s.incomplete,
		"exception_count": s.exceptions, "technical_failure_count": s.technical, "business_difference_count": s.differences,
		"archive_verified": s.verified, "archive_pending": s.pending, "archive_unknown": s.total - s.verified - s.pending}
	if state == "NOT_CONNECTED" {
		for key := range body {
			body[key] = nil
		}
	}
	body["source_state"] = state
	reviewProjectionBasis(body, basis)
	return body
}

func reviewProjectionBasis(body map[string]any, basis string) {
	if basis != "" {
		body["date_basis"] = basis
		body["source"] = "CORE_REVIEW_TASK_PROJECTION"
	}
}

func validReviewFilters(basis, exception string) bool {
	return (basis == "" || basis == "task_created") && contains([]string{"", "true", "technical_failure", "business_difference"}, exception)
}

// A dispatched task can finish or fail before Functions updates its summary.
// Use only an execution already checked against the task's exact binding.
// A completed dispatch alone cannot certify the business result.
func reviewManagementState(workspace, execution string) string {
	switch execution {
	case "FAILED", "AUTH_EXPIRED", "BLOCKED", "EXPIRED", "CANCELLED", "CANCEL_REQUESTED", "CLEANUP_PENDING":
		return execution
	case "OUTCOME_UNKNOWN":
		return "UNKNOWN"
	case "RUNNING":
		if contains([]string{"WAITING_FOR_USER", "AUTH_EXPIRED", "ARCHIVE_PENDING"}, workspace) {
			return workspace
		}
		return execution
	case "SCHEDULED", "QUEUED", "CLAIMED", "WAITING_FOR_USER", "UPLOAD_PENDING", "VALIDATING":
		return execution
	default:
		return workspace
	}
}
