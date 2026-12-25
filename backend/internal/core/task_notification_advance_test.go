package core

import (
	"context"
	"strings"
	"testing"
	"time"
)

func prepareAdvance(t *testing.T, a *App, brand string, due time.Time) reviewSchedule {
	t.Helper()
	row := reviewSchedule{ID: newID(), TaskID: "review-task", ExecutionID: "review-ex", EmployeeID: "user", BrandID: brand, ApplicationID: "p4-paired-review", DueAt: due, Status: "SCHEDULED"}
	if err := a.DB.Model(&Execution{}).Where("id = ?", row.ExecutionID).Update("state", "SCHEDULED").Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.queueReviewAdvance(a.DB, row); err != nil {
		t.Fatal(err)
	}
	return row
}

func TestReviewAdvance(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			a := reviewNotifyFixture(t, brand)
			msgs := reviewMessages{}
			pass := func() {
				t.Helper()
				if err := a.RunTaskNotificationPass(context.Background(), msgs); err != nil {
					t.Fatal(err)
				}
			}
			due := now().Add(3 * time.Minute)
			r := prepareAdvance(t, a, brand, due)
			var notice TaskNotification
			if err := a.DB.Take(&notice, "execution_id = ? AND trigger = ?", r.ExecutionID, reviewAdvance).Error; err != nil || !notice.RemindAt.Equal(due.Add(-5*time.Minute)) {
				t.Fatal(err, notice)
			}
			if brand == "11111111111111111111111111111111" {
				requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", taskNotificationInput{RecipientID: peerBinding, AdditionalRecipientIDs: []string{immediateNotificationRecipient}, IncludeResult: true}, 200)
				var n int64
				if err := a.DB.Model(&TaskNotification{}).Where("execution_id = ? AND status = ?", r.ExecutionID, "AWAITING").Count(&n).Error; err != nil || n != 2 {
					t.Fatal(err, n)
				}
			}
			pass()
			pass()
			if len(msgs) != 1 || len(msgs["ou_fixture"]) != 1 || !strings.Contains(msgs["ou_fixture"][0], "定时复查") {
				t.Fatal(msgs)
			}
			if brand == "11111111111111111111111111111111" {
				finishReviewNotify(t, a, brand)
				pass()
				pass()
				if len(msgs["ou_fixture"]) != 2 || len(msgs["ou_synthetic_target"]) != 1 || !strings.Contains(msgs["ou_synthetic_target"][0], "核对通过") {
					t.Fatal(msgs)
				}
			}
		})
	}
}

func TestReviewAdvanceSuppression(t *testing.T) {
	for _, tc := range []string{"cancel", "late", "future", "reassigned", "unbound"} {
		t.Run(tc, func(t *testing.T) {
			a := reviewNotifyFixture(t, "11111111111111111111111111111111")
			due := now().Add(time.Minute)
			if tc == "future" {
				due = now().Add(6 * time.Minute)
			}
			if tc == "unbound" {
				if err := a.DB.Model(&TaskNotificationRecipientBinding{}).Where("employee_id = ?", "user").Update("active", false).Error; err != nil {
					t.Fatal(err)
				}
			}
			r := prepareAdvance(t, a, "11111111111111111111111111111111", due)
			switch tc {
			case "cancel":
				if err := transitionSchedule(a.DB, &r, "CANCELLED", "CANCELLED"); err != nil {
					t.Fatal(err)
				}
			case "late":
				if err := a.DB.Model(&reviewSchedule{}).Where("id = ?", r.ID).Update("due_at", now().Add(-time.Second)).Error; err != nil {
					t.Fatal(err)
				}
			case "reassigned":
				if err := a.DB.Model(&TaskNotificationRecipientBinding{}).Where("employee_id = ?", "user").Update("employee_id", "target").Error; err != nil {
					t.Fatal(err)
				}
			}
			msgs := reviewMessages{}
			if err := a.RunTaskNotificationPass(context.Background(), msgs); err != nil || len(msgs) != 0 {
				t.Fatal(err, msgs)
			}
		})
	}
}
