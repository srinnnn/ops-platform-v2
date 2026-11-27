package core

import (
	"context"
	"database/sql"
	"errors"
	"gorm.io/gorm"
	"testing"
)

type lostReceiptPool struct{ *sql.DB }
type lostReceiptTx struct{ *sql.Tx }

func (p lostReceiptPool) BeginTx(ctx context.Context, opts *sql.TxOptions) (gorm.ConnPool, error) {
	tx, err := p.DB.BeginTx(ctx, opts)
	if err != nil {
		return nil, err
	}
	return &lostReceiptTx{tx}, nil
}
func (tx lostReceiptTx) Commit() error {
	if err := tx.Tx.Commit(); err != nil {
		return err
	}
	return errors.New("synthetic-commit-receipt-lost")
}
func TestCommitReceiptLossIsUnknownWithoutReplay(t *testing.T) {
	a := testApp(t)
	pool, _ := a.DB.DB()
	db := a.DB.Session(&gorm.Session{NewDB: true, Initialized: true})
	db.Statement.ConnPool = &lostReceiptPool{pool}
	id := newID()
	calls := 0
	err := coreTransaction(db, func(tx *gorm.DB) error { calls++; return tx.Create(&Employee{ID: id, Revision: 1}).Error })
	var api *APIError
	if !errors.As(err, &api) || api.Status != 503 || api.Outcome != "UNKNOWN" || calls != 1 {
		t.Fatal("lost commit receipt misclassified", err, calls)
	}
	var count int64
	if e := a.DB.Model(&Employee{}).Where("id = ?", id).Count(&count).Error; e != nil || count != 1 {
		t.Fatal("fixture did not commit before receipt loss", e, count)
	}
}
