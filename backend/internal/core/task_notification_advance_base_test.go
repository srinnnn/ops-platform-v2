//go:build baseplatform

package core

import (
	"context"
	"testing"
	"time"
)

func TestReleasedReviewAdvanceSubmission(t *testing.T) {
	f := newReleasedReviewFixture(t, "22222222222222222222222222222222")
	a := seedNotificationFixture(t, f.a)
	receipt := f.prepareSchedule(t, "scheduled-owner", now().Add(2*time.Minute))
	var count int64
	if err := a.DB.Model(&TaskNotification{}).Where("execution_id = ? AND trigger = ?", receipt["execution_id"], reviewAdvance).Count(&count).Error; err != nil || count != 1 {
		t.Fatal(count, err)
	}
	msgs := reviewMessages{}
	if err := a.RunTaskNotificationPass(context.Background(), msgs); err != nil || len(msgs) != 1 || len(msgs["ou_fixture"]) != 1 {
		t.Fatal(err, msgs)
	}
}
