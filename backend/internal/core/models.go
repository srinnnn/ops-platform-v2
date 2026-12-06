package core

import "time"

type Employee struct {
	ID         string `gorm:"primaryKey;size:128" json:"employee_id"`
	Name       string `gorm:"size:200" json:"name"`
	Status     string `gorm:"size:16" json:"status"`
	Superadmin bool   `json:"is_superadmin"`
	Revision   int64  `json:"revision"`
}
type IdentityMapping struct {
	ID         string `gorm:"primaryKey;size:128" json:"mapping_id"`
	SubjectKey string `gorm:"uniqueIndex;size:64" json:"-"`
	EmployeeID string `gorm:"index;size:128" json:"employee_id"`
	Revision   int64  `json:"revision"`
}
type Brand struct {
	ID                 string   `gorm:"primaryKey;size:128" json:"brand_id"`
	Name               string   `gorm:"size:200" json:"name"`
	Status             string   `gorm:"size:16" json:"status"`
	Epoch              int64    `json:"access_epoch"`
	Revision           int64    `json:"revision"`
	OfficialName       *string  `gorm:"size:200" json:"official_name"`
	Aliases            []string `gorm:"serializer:json;type:text" json:"aliases"`
	VerificationStatus string   `gorm:"size:16" json:"verification_status"`
}
type Application struct {
	ID       string   `gorm:"primaryKey;size:128" json:"application_id"`
	ModuleID string   `gorm:"size:2" json:"module_id"`
	Name     string   `gorm:"size:200" json:"name"`
	Actions  []string `gorm:"serializer:json;type:text" json:"actions"`
	Active   bool     `json:"active"`
	Revision int64    `json:"revision"`
}
type BrandApplication struct {
	BrandID       string `gorm:"primaryKey;size:128" json:"brand_id"`
	ApplicationID string `gorm:"primaryKey;size:128" json:"application_id"`
	Active        bool   `json:"enabled"`
	Revision      int64  `json:"revision"`
}
type Permission struct {
	ModuleID      string `json:"module_id"`
	ApplicationID string `json:"application_id"`
	Action        string `json:"action"`
}
type Role struct {
	ID          string       `gorm:"primaryKey;size:128" json:"role_id"`
	Name        string       `gorm:"size:200" json:"name"`
	Permissions []Permission `gorm:"serializer:json;type:text" json:"permissions"`
	Revision    int64        `json:"revision"`
}
type BrandMembership struct {
	Confirmed  bool   `json:"confirmed"`
	EmployeeID string `gorm:"primaryKey;size:128" json:"employee_id"`
	BrandID    string `gorm:"primaryKey;size:128" json:"brand_id"`
	Epoch      int64  `json:"brand_epoch"`
	Active     bool   `json:"active"`
	Revision   int64  `json:"revision"`
}
type ModuleMembership struct {
	Confirmed  bool   `json:"confirmed"`
	EmployeeID string `gorm:"primaryKey;size:128" json:"employee_id"`
	BrandID    string `gorm:"primaryKey;size:128" json:"brand_id"`
	ModuleID   string `gorm:"primaryKey;size:2" json:"module_id"`
	Epoch      int64  `json:"brand_epoch"`
	Active     bool   `json:"active"`
	Revision   int64  `json:"revision"`
}
type Grant struct {
	ID            string     `gorm:"primaryKey;size:128" json:"grant_id"`
	EmployeeID    string     `gorm:"index;size:128" json:"employee_id"`
	BrandID       string     `gorm:"index;size:128" json:"brand_id"`
	Epoch         int64      `json:"-"`
	ModuleID      string     `gorm:"size:2" json:"module_id"`
	ApplicationID string     `gorm:"size:128" json:"application_id"`
	RoleID        *string    `gorm:"size:128" json:"role_id"`
	Actions       []string   `gorm:"serializer:json;type:text" json:"actions"`
	StartsAt      *time.Time `json:"starts_at"`
	ExpiresAt     *time.Time `json:"expires_at"`
	Status        string     `gorm:"size:16" json:"status"`
	Reason        string     `gorm:"size:500" json:"reason"`
	GrantedBy     string     `gorm:"size:128" json:"granted_by"`
	Revision      int64      `json:"revision"`
}
type IdempotencyRecord struct {
	KeyHash     string `gorm:"primaryKey;size:64"`
	RequestHash string `gorm:"size:64"`
	Response    string `gorm:"type:text"`
	Owner       string `gorm:"size:32"`
	CreatedAt   time.Time
}
type AuditEvent struct {
	ID            string         `gorm:"primaryKey;size:128" json:"receipt_id"`
	Source        string         `gorm:"uniqueIndex:audit_source_event;size:128" json:"source_application"`
	EventID       string         `gorm:"uniqueIndex:audit_source_event;size:128" json:"event_id"`
	ActorID       string         `gorm:"size:128" json:"actor_id"`
	BrandID       string         `gorm:"index;size:128" json:"brand_id"`
	ApplicationID string         `gorm:"size:128" json:"application_id"`
	Action        string         `gorm:"size:128" json:"action"`
	Status        string         `gorm:"size:16" json:"status"`
	Category      string         `gorm:"size:20" json:"category"`
	ContentHash   string         `gorm:"size:64" json:"-"`
	Details       map[string]any `gorm:"serializer:json;type:text" json:"details"`
	OccurredAt    time.Time      `json:"occurred_at"`
	ReceivedAt    time.Time      `json:"received_at"`
}
type FileRecord struct {
	ID             string    `gorm:"primaryKey;size:128" json:"file_id"`
	BrandID        string    `gorm:"index;size:128" json:"brand_id"`
	ModuleID       string    `gorm:"size:2" json:"module_id"`
	ApplicationID  string    `gorm:"size:128" json:"application_id"`
	TaskID         string    `gorm:"size:128" json:"task_id"`
	OriginalName   string    `gorm:"size:255" json:"original_name"`
	MimeType       string    `gorm:"size:100" json:"mime_type"`
	Size           int64     `json:"size"`
	SHA256         string    `gorm:"size:64" json:"sha256"`
	StorageKey     string    `gorm:"uniqueIndex;size:128" json:"-"`
	LineageID      string    `gorm:"uniqueIndex:file_version;size:128" json:"-"`
	Version        int64     `gorm:"uniqueIndex:file_version" json:"version"`
	PreviousFileID string    `gorm:"size:128" json:"previous_file_id"`
	CreatedBy      string    `gorm:"size:128" json:"created_by"`
	CreatedAt      time.Time `json:"created_at"`
}
type FileAuthorization struct {
	ID         string    `gorm:"primaryKey;size:128" json:"authorization_id"`
	FileID     string    `gorm:"size:128" json:"file_id"`
	EmployeeID string    `gorm:"size:128" json:"-"`
	ExpiresAt  time.Time `json:"expires_at"`
}
type OAuthAttempt struct {
	StateHash   string `gorm:"primaryKey;size:64"`
	BrowserHash string `gorm:"size:64"`
	SecretRef   string `gorm:"size:128"`
	ExpiresAt   time.Time
	Consumed    bool
}
type LoginSession struct {
	SessionHash string `gorm:"primaryKey;size:64"`
	EmployeeID  string `gorm:"size:128;index"`
	CSRFHash    string `gorm:"size:64"`
	TokenRef    string `gorm:"size:128"`
	ExpiresAt   time.Time
	Active      bool
	Revoked     bool
}

func modelList() []any {
	return []any{&Employee{}, &IdentityMapping{}, &Brand{}, &Application{}, &BrandApplication{}, &Role{}, &Grant{}, &BrandMembership{}, &ModuleMembership{}, &IdempotencyRecord{}, &AuditEvent{}, &FileRecord{}, &FileAuthorization{}, &OAuthAttempt{}, &LoginSession{}, &Resource{}, &Execution{}, &AccountLock{}, &ResourceEvent{}, &Dataset{}, &DatasetGrant{}, &WarehouseOperation{}}
}
