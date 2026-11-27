package core

import "time"

type FieldSpec struct {
	Type     string `json:"type"`
	Nullable bool   `json:"nullable"`
}
type Dataset struct {
	ID            string               `gorm:"primaryKey;size:128" json:"dataset_id"`
	SchemaVersion string               `gorm:"size:128" json:"schema_version"`
	Fields        map[string]FieldSpec `gorm:"serializer:json;type:text" json:"fields"`
	BrandField    string               `gorm:"size:128" json:"brand_field"`
}
type DatasetGrant struct {
	EmployeeID string `gorm:"primaryKey;size:128" json:"employee_id"`
	DatasetID  string `gorm:"primaryKey;size:128" json:"dataset_id"`
	CanRead    bool   `json:"can_read"`
	CanWrite   bool   `json:"can_write"`
}
type WarehouseOperation struct {
	ID            string    `gorm:"primaryKey;size:128" json:"operation_id"`
	DatasetID     string    `gorm:"uniqueIndex:warehouse_batch;size:128" json:"dataset_id"`
	BrandID       string    `gorm:"uniqueIndex:warehouse_batch;size:128" json:"brand_id"`
	BatchID       string    `gorm:"uniqueIndex:warehouse_batch;size:128" json:"batch_id"`
	ApplicationID string    `gorm:"size:128" json:"-"`
	ModuleID      string    `gorm:"size:2" json:"-"`
	TaskID        string    `gorm:"size:128" json:"-"`
	DataRef       string    `gorm:"size:128" json:"-"`
	SHA256        string    `gorm:"size:64" json:"-"`
	State         string    `gorm:"size:16" json:"state"`
	ReadbackRef   string    `gorm:"size:128" json:"readback_ref"`
	ErrorCode     string    `gorm:"size:128" json:"error_code"`
	CreatedAt     time.Time `json:"-"`
}
