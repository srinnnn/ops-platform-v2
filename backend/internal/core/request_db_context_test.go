package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestRequestCancellationReleasesDatabaseConnection(t *testing.T) {
	app := testApp(t)
	pool, err := app.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	conn, err := pool.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	for _, path := range []string{"/health/ready", "/api/core/v1/employees"} {
		t.Run(path, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			req := httptest.NewRequest(http.MethodGet, path, nil).WithContext(ctx)
			req.Header.Set("X-Synthetic-Identity", "admin")
			response := httptest.NewRecorder()
			done := make(chan struct{})
			before := pool.Stats().WaitCount
			go func() {
				defer close(done)
				app.ServeHTTP(response, req)
			}()
			deadline := time.After(3 * time.Second)
			for pool.Stats().WaitCount == before {
				select {
				case <-done:
					t.Fatalf("request did not wait for the connection: %d", response.Code)
				case <-deadline:
					t.Fatal("request never entered the pool wait")
				case <-time.After(time.Millisecond):
				}
			}
			cancel()
			select {
			case <-done:
				if response.Code != http.StatusServiceUnavailable {
					t.Fatalf("got %d, want 503", response.Code)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("request did not leave the connection wait on cancellation")
			}
		})
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	if err := pool.PingContext(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestCoreTransactionCancellationBeforeCommitRollsBack(t *testing.T) {
	app := testApp(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	err := coreTransaction(app.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := tx.Create(&Employee{ID: "canceled-write", Name: "Synthetic", Status: "ACTIVE"}).Error; err != nil {
			return err
		}
		cancel()
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want known pre-commit cancellation", err)
	}
	var count int64
	if err := app.DB.Model(&Employee{}).Where("id = ?", "canceled-write").Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("canceled write count=%d, err=%v", count, err)
	}
}

type cancelAfterWarehouseWrite struct {
	*SyntheticWarehouse
	cancel context.CancelFunc
}

func (adapter cancelAfterWarehouseWrite) Write(id, dataset, brand, batch string, rows []map[string]any) error {
	err := adapter.SyntheticWarehouse.Write(id, dataset, brand, batch, rows)
	adapter.cancel()
	return err
}

func TestWarehouseCancellationAfterWriteStillRecordsOutcome(t *testing.T) {
	app, brand, synthetic := warehouseSeed(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	app.Warehouse = cancelAfterWarehouseWrite{SyntheticWarehouse: synthetic, cancel: cancel}
	body, err := json.Marshal(warehouseBody(synthetic, brand))
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/core/v1/warehouse/write-requests", bytes.NewReader(body)).WithContext(ctx)
	req.Header.Set("X-Synthetic-Identity", "admin")
	req.Header.Set("Idempotency-Key", "synthetic-cancel")
	response := httptest.NewRecorder()
	app.ServeHTTP(response, req)
	var operation WarehouseOperation
	if err := app.DB.First(&operation, "brand_id = ?", brand).Error; err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusAccepted || operation.State != "COMMITTED" || len(synthetic.writes) != 1 {
		t.Fatalf("post-write cancellation: status=%d, state=%s, writes=%d", response.Code, operation.State, len(synthetic.writes))
	}
}

func TestHAContractCheckDistinguishesDependencyFailureAndMismatch(t *testing.T) {
	for _, scenario := range []struct {
		name string
		code string
	}{
		{"query-failure", "DEPENDENCY_UNAVAILABLE"},
		{"canceled-during-query", "DEPENDENCY_UNAVAILABLE"},
		{"different-contract", "HA_CONTRACT_MISMATCH"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			base, config, vault := haFixture(t)
			if err := InitializeHAContract(config, base.DB, vault); err != nil {
				t.Fatal(err)
			}
			app := haNode(t, base, config, vault)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if scenario.name == "different-contract" {
				if err := base.DB.Model(&HAContract{}).Where("id = ?", "core").Update("config_digest", "synthetic-mismatch").Error; err != nil {
					t.Fatal(err)
				}
			} else {
				err := base.DB.Callback().Query().Before("gorm:query").Register("test:fail_ha_contract_lookup", func(tx *gorm.DB) {
					if tx.Statement.Table != "ha_contracts" {
						return
					}
					if scenario.name == "canceled-during-query" {
						cancel()
						return
					}
					tx.AddError(errors.New("synthetic-private-driver-detail"))
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			req := httptest.NewRequest(http.MethodGet, "/health/ready", nil).WithContext(ctx)
			response := httptest.NewRecorder()
			app.ServeHTTP(response, req)
			if response.Code != http.StatusServiceUnavailable {
				t.Fatalf("got %d, want 503", response.Code)
			}
			assertAuthError(t, response, scenario.code)
			if scenario.name == "canceled-during-query" && !errors.Is(ctx.Err(), context.Canceled) {
				t.Fatal("fixture never canceled the contract query")
			}
		})
	}
}
