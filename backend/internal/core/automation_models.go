package core

import "time"

type Resource struct {
	ID             string     `gorm:"primaryKey;size:128" json:"resource_id"`
	OwnerSubject   string     `gorm:"size:128" json:"-"`
	EmployeeID     string     `gorm:"size:128;index" json:"-"`
	Kind           string     `gorm:"size:32" json:"resource_kind"`
	Generation     int64      `json:"resource_generation"`
	RuntimeVersion string     `gorm:"size:32" json:"runtime_version"`
	Capabilities   []string   `gorm:"serializer:json;type:text" json:"capabilities"`
	State          string     `gorm:"size:24" json:"state"`
	Revision       int64      `json:"revision"`
	LastHeartbeat  *time.Time `json:"last_heartbeat_at"`
}
type Execution struct {
	ID                string         `gorm:"primaryKey;size:128" json:"execution_id"`
	SourceApplication string         `gorm:"size:128" json:"source_application"`
	EmployeeID        string         `gorm:"size:128" json:"-"`
	BrandID           string         `gorm:"size:128;index" json:"brand_id"`
	AccountRef        string         `gorm:"size:128" json:"-"`
	Kind              string         `gorm:"size:32" json:"-"`
	Envelope          map[string]any `gorm:"serializer:json;type:text" json:"-"`
	State             string         `gorm:"size:32;index" json:"dispatch_state"`
	Revision          int64          `json:"revision"`
	EventRevision     int64          `json:"-"`
	ResourceID        string         `gorm:"size:128;index" json:"-"`
	LeaseID           string         `gorm:"size:128" json:"lease_id"`
	Fence             int64          `json:"fencing_token"`
	LeaseExpiresAt    *time.Time     `json:"lease_expires_at"`
	ExpiresAt         time.Time      `gorm:"index" json:"-"`
	ResultRef         string         `gorm:"size:128" json:"result_ref"`
	ErrorCode         string         `gorm:"size:128" json:"error_code"`
	ClosureState      string         `gorm:"size:32" json:"closure_state"`
	RecoveryRef       string         `gorm:"size:128" json:"-"`
	CreatedAt         time.Time      `json:"-"`
}
type AccountLock struct {
	AccountRef  string `gorm:"primaryKey;size:128"`
	ExecutionID string `gorm:"size:128"`
	Fence       int64
}
type ResourceEvent struct {
	ID          string         `gorm:"primaryKey;size:128"`
	Sender      string         `gorm:"uniqueIndex:runtime_event;size:128"`
	EventID     string         `gorm:"uniqueIndex:runtime_event;size:128"`
	ContentHash string         `gorm:"size:64"`
	ExecutionID string         `gorm:"size:128"`
	Receipt     map[string]any `gorm:"serializer:json;type:text"`
	Report      map[string]any `gorm:"serializer:json;type:text"`
}
