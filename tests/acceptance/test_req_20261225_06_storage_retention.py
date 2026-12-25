"""Locked acceptance tests for REQ-20261225-06: platform-wide storage retention governance."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
FUNCTIONS_DIR = REPO_ROOT / "functions"
REQUIREMENTS_CI = FUNCTIONS_DIR / "requirements-ci.txt"

FORBIDDEN_BRAND_TOKENS = (
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "bape",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

NEW_FILES_TO_CHECK = (
    BACKEND_DIR / "internal" / "core" / "storage_retention_migration.go",
    BACKEND_DIR / "internal" / "core" / "storage_retention.go",
    BACKEND_DIR / "internal" / "core" / "storage_retention_test.go",
    BACKEND_DIR / "cmd" / "core" / "storage_retention_cli_test.go",
)

GO_ACCEPTANCE_TEST_SOURCE = r'''package core

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestAcceptanceREQ2026122506StorageRetentionDefaultsAndConfig(t *testing.T) {
	if DefaultDraftRetentionDays != 3 {
		t.Fatalf("DefaultDraftRetentionDays=%d want 3", DefaultDraftRetentionDays)
	}
	if DefaultDetailAndFileRetentionDays != 180 {
		t.Fatalf("DefaultDetailAndFileRetentionDays=%d want 180", DefaultDetailAndFileRetentionDays)
	}

	eff, err := EffectiveStorageRetention(Config{})
	if err != nil {
		t.Fatalf("default config rejected: %v", err)
	}
	if eff.DraftTTLDays != 3 || eff.DetailAndFileTTLDays != 180 || eff.AutoPruneEnabled {
		t.Fatalf("unexpected effective default config: %+v", eff)
	}

	badConfigs := []StorageRetentionConfig{
		{DraftTTLDays: -1, DetailAndFileTTLDays: 180},
		{DraftTTLDays: 10, DetailAndFileTTLDays: 5},
		{DraftTTLDays: 3, DetailAndFileTTLDays: 180, BatchLimit: -1},
		{DraftTTLDays: 3, DetailAndFileTTLDays: 180, BatchLimit: 99999},
		{DraftTTLDays: 3, DetailAndFileTTLDays: 180, AutoPruneEnabled: true, AutoPruneIntervalSeconds: 10},
	}
	for i, bad := range badConfigs {
		cfg := bad
		if _, err := EffectiveStorageRetention(Config{StorageRetention: &cfg}); err == nil {
			t.Fatalf("case %d: expected invalid retention config to fail", i)
		}
	}
}

func setupRetentionFixture(t *testing.T) (*App, string, string, string, string, string, string) {
	t.Helper()
	const brandID = "77777777777777777777777777777777"
	const appID = "p4-legacy-review"
	const owner = "user"
	const outsider = "outsider"

	seed := seedLegacyApp(t, "view", "execute", "file.upload", "file.download", "file.metadata.read", "file.metadata.create")
	if err := seed.DB.Create(&Employee{ID: outsider, Name: "Outsider", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatalf("create outsider: %v", err)
	}
	seed.Identity.(*SyntheticIdentity).Principals[outsider] = Principal{
		Subject:    outsider,
		Kind:       "employee",
		EmployeeID: outsider,
	}
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
		"brand_id": brandID, "module_id": "P4", "application_id": appID,
		"actions": []string{"view", "execute", "file.upload", "file.download", "file.metadata.read", "file.metadata.create"},
		"expected_revision": 1, "reason": "retention acceptance fixture",
	}, 201)

	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatalf("MigrateTaskBindings: %v", err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatalf("MigrateTaskWorkspaces: %v", err)
	}
	if err := MigrateStorageRetention(seed.DB); err != nil {
		t.Fatalf("MigrateStorageRetention: %v", err)
	}
	// Idempotent second call must succeed.
	if err := MigrateStorageRetention(seed.DB); err != nil {
		t.Fatalf("MigrateStorageRetention second call: %v", err)
	}

	cfg := seed.Config
	cfg.EnableLocal = true
	cfg.StorageRoot = t.TempDir()
	sharedBearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	wsBearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	cfg.SharedWorkload = &SharedWorkloadConfig{
		ServiceID:            "fixture-service",
		SigningKeyRef:        "workspace-sign",
		VerifierRef:          "workspace-verify",
		WorkspaceVerifierRef: "workspace-p4-verify",
	}
	vault := &MemoryVault{Values: map[string]string{
		"workspace-verify":    textHash(sharedBearer),
		"workspace-p4-verify": textHash(wsBearer),
	}}
	app, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatalf("NewApp: %v", err)
	}
	return app, cfg.StorageRoot, wsBearer, owner, outsider, brandID, appID
}

func writePhysicalTestFile(t *testing.T, storageDir, key string, data []byte) string {
	t.Helper()
	path := filepath.Join(storageDir, key)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatalf("write physical file %s: %v", key, err)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestAcceptanceREQ2026122506DraftAndDetailRetentionLifecycle(t *testing.T) {
	app, storageDir, wsBearer, owner, outsider, brandID, appID := setupRetentionFixture(t)
	scope := workspaceScope{service: "fixture-service", module: "P4", app: appID, brand: brandID}
	evalNow := time.Date(2027, 6, 15, 12, 0, 0, 0, time.UTC)

	createWorkspace := func(taskID, idem, payload, summary string) {
		if basePlatformDelivery {
			// baseplatform intentionally blocks historical workspace HTTP writes (503).
			// Seed the row directly to verify retention pruning & read-side compatibility.
			row := serviceTaskWorkspace{
				TaskKey:        scope.key("task", taskID),
				OwnerKey:       scope.key("request", owner, idem),
				EmployeeScope:  scope.key("employee", owner),
				CreationNonce:  newID(),
				TaskID:         taskID,
				EmployeeID:     owner,
				IdempotencyKey: idem,
				RequestSHA256:  textHash(taskID + ":" + idem),
				Revision:       1,
				Payload:        workspaceJSON(payload),
				Summary:        workspaceJSON(summary),
			}
			if err := app.DB.Create(&row).Error; err != nil {
				t.Fatalf("seed workspace %s: %v", taskID, err)
			}
			if err := app.DB.Create(&WorkspaceRetentionRecord{
				TaskKey:        row.TaskKey,
				ModuleID:       scope.module,
				ApplicationID:  scope.app,
				BrandID:        scope.brand,
				TaskID:         row.TaskID,
				EmployeeID:     row.EmployeeID,
				LifecycleState: RetentionLifecycleDraft,
				RetentionState: WorkspaceRetentionActive,
				CreatedAt:      evalNow,
				UpdatedAt:      evalNow,
				DraftTTLDays:   DefaultDraftRetentionDays,
				DetailTTLDays:  DefaultDetailAndFileRetentionDays,
			}).Error; err != nil {
				t.Fatalf("seed retention %s: %v", taskID, err)
			}
			return
		}
		body := createWorkspaceRequest{
			TaskID:         taskID,
			EmployeeID:     owner,
			IdempotencyKey: idem,
			RequestSHA256:  textHash(taskID + ":" + idem),
			Payload:        json.RawMessage(payload),
			Summary:        json.RawMessage(summary),
		}
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "/api/core/v1/service-task-workspaces/P4/"+appID+"/"+brandID+"/tasks", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+wsBearer)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create workspace %s failed: code=%d body=%s", taskID, rec.Code, rec.Body.String())
		}
	}

	// 1) Draft > 3 days old (4 days old) + exclusive temp file -> MUST be pruned.
	createWorkspace("task-draft-old", "idem-draft-old", `{"task":{"state":"DRAFT","blob":"big-draft-temp"}}`, `{"task_id":"task-draft-old","state":"DRAFT"}`)
	oldDraftTime := evalNow.Add(-4 * 24 * time.Hour)
	if err := app.DB.Model(&WorkspaceRetentionRecord{}).
		Where("task_key = ?", scope.key("task", "task-draft-old")).
		Updates(map[string]any{"created_at": oldDraftTime, "updated_at": oldDraftTime}).Error; err != nil {
		t.Fatal(err)
	}
	draftKey := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	draftData := []byte("draft workbook bytes")
	draftSHA := writePhysicalTestFile(t, storageDir, draftKey, draftData)
	if err := app.DB.Create(&FileRecord{
		ID: "file-draft-old", BrandID: brandID, ModuleID: "P4", ApplicationID: appID,
		TaskID: "task-draft-old", OriginalName: "draft.xlsx", MimeType: "application/octet-stream",
		Size: int64(len(draftData)), SHA256: draftSHA, StorageKey: draftKey,
		LineageID: "lin-draft-old", Version: 1, CreatedBy: owner, CreatedAt: oldDraftTime,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 2) Draft < 3 days old (2 days old) -> MUST be kept.
	createWorkspace("task-draft-fresh", "idem-draft-fresh", `{"task":{"state":"DRAFT"}}`, `{"task_id":"task-draft-fresh","state":"DRAFT"}`)
	freshDraftTime := evalNow.Add(-2 * 24 * time.Hour)
	if err := app.DB.Model(&WorkspaceRetentionRecord{}).
		Where("task_key = ?", scope.key("task", "task-draft-fresh")).
		Updates(map[string]any{"created_at": freshDraftTime, "updated_at": freshDraftTime}).Error; err != nil {
		t.Fatal(err)
	}

	// 3) Draft > 3 days old BUT has a serviceTaskBinding + RUNNING execution -> MUST be protected!
	createWorkspace("task-draft-bound", "idem-draft-bound", `{"task":{"state":"QUEUED"}}`, `{"task_id":"task-draft-bound","state":"QUEUED"}`)
	if err := app.DB.Model(&WorkspaceRetentionRecord{}).
		Where("task_key = ?", scope.key("task", "task-draft-bound")).
		Updates(map[string]any{"created_at": oldDraftTime, "updated_at": oldDraftTime}).Error; err != nil {
		t.Fatal(err)
	}
	exp := evalNow.Add(time.Hour)
	if err := app.DB.Create(&serviceTaskBinding{
		ID: bindingID("fixture-service", "task-draft-bound"), ServiceID: "fixture-service",
		SharedTaskScope: SharedTaskScope{ModuleID: "P4", ApplicationID: appID, BrandID: brandID, TaskID: "task-draft-bound"},
		EmployeeID: owner, ExecutionID: "exec-inflight-1", ExpiresAt: &exp,
	}).Error; err != nil {
		t.Fatal(err)
	}
	leaseUntil := evalNow.Add(10 * time.Minute)
	if err := app.DB.Create(&Execution{
		ID: "exec-inflight-1", SourceApplication: appID, EmployeeID: owner, BrandID: brandID,
		Kind: "review", State: "RUNNING", Revision: 1, LeaseExpiresAt: &leaseUntil,
		ExpiresAt: exp, CreatedAt: oldDraftTime,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 4) Committed terminal task >= 180 days old (185 days) + original file -> payload pruned, file purged, summary PERMANENT!
	permanentSummary := `{"task_id":"task-old-done","state":"COMPLETED","conclusion":"MISMATCH","missing_count":12}`
	createWorkspace("task-old-done", "idem-old-done", `{"task":{"state":"COMPLETED","huge_codes":["001","002","003"]}}`, permanentSummary)
	oldDoneTime := evalNow.Add(-185 * 24 * time.Hour)
	if err := app.DB.Model(&WorkspaceRetentionRecord{}).
		Where("task_key = ?", scope.key("task", "task-old-done")).
		Updates(map[string]any{
			"lifecycle_state": RetentionLifecycleTerminal,
			"created_at":      oldDoneTime,
			"updated_at":      oldDoneTime,
			"committed_at":    &oldDoneTime,
			"terminal_at":     &oldDoneTime,
		}).Error; err != nil {
		t.Fatal(err)
	}
	oldFileKey := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	oldFileData := []byte("original 185-day workbook content")
	oldFileSHA := writePhysicalTestFile(t, storageDir, oldFileKey, oldFileData)
	if err := app.DB.Create(&FileRecord{
		ID: "file-old-done", BrandID: brandID, ModuleID: "P4", ApplicationID: appID,
		TaskID: "task-old-done", OriginalName: "promo-old.xlsx", MimeType: "application/octet-stream",
		Size: int64(len(oldFileData)), SHA256: oldFileSHA, StorageKey: oldFileKey,
		LineageID: "lin-old-done", Version: 1, CreatedBy: owner, CreatedAt: oldDoneTime,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 5) Terminal task < 180 days old (90 days) -> MUST be kept intact.
	createWorkspace("task-recent-done", "idem-recent-done", `{"task":{"state":"COMPLETED","huge_codes":["999"]}}`, `{"task_id":"task-recent-done","state":"COMPLETED"}`)
	recentDoneTime := evalNow.Add(-90 * 24 * time.Hour)
	if err := app.DB.Model(&WorkspaceRetentionRecord{}).
		Where("task_key = ?", scope.key("task", "task-recent-done")).
		Updates(map[string]any{
			"lifecycle_state": RetentionLifecycleTerminal,
			"created_at":      recentDoneTime,
			"updated_at":      recentDoneTime,
			"committed_at":    &recentDoneTime,
			"terminal_at":     &recentDoneTime,
		}).Error; err != nil {
		t.Fatal(err)
	}

	// 6) Legacy task without retention record and without any verifiable time -> MUST skip as unverified.
	legacyRow := serviceTaskWorkspace{
		TaskKey: scope.key("task", "task-legacy-notime"), OwnerKey: scope.key("request", owner, "idem-legacy-notime"),
		EmployeeScope: scope.key("employee", owner), CreationNonce: newID(), TaskID: "task-legacy-notime",
		EmployeeID: owner, IdempotencyKey: "idem-legacy-notime", RequestSHA256: textHash("legacy"),
		Revision: 1, Payload: `{"task":{"state":"COMPLETED"}}`, Summary: `{"task_id":"task-legacy-notime"}`,
	}
	if err := app.DB.Create(&legacyRow).Error; err != nil {
		t.Fatal(err)
	}

	// Dry-run first: MUST not mutate DB or delete any physical file.
	dryReport, err := PruneStorageRetention(context.Background(), app.Config, app.DB, StorageRetentionPruneOptions{
		DryRun: true,
		Now:    func() time.Time { return evalNow },
	})
	if err != nil {
		t.Fatalf("dry-run failed: %v", err)
	}
	if !dryReport.DryRun || dryReport.EligibleDrafts != 1 || dryReport.PrunedDrafts != 0 ||
		dryReport.EligibleDetailPrunes != 1 || dryReport.PrunedDetails != 0 ||
		dryReport.EligibleFiles != 2 || dryReport.PurgedFiles != 0 ||
		dryReport.ProtectedInflightCount < 1 || dryReport.SkippedUnverifiedTimeCount < 1 {
		t.Fatalf("unexpected dry-run report: %+v", dryReport)
	}
	if _, err := os.Stat(filepath.Join(storageDir, draftKey)); err != nil {
		t.Fatalf("dry-run deleted draft file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(storageDir, oldFileKey)); err != nil {
		t.Fatalf("dry-run deleted 180d file: %v", err)
	}

	// Execute prune.
	execReport, err := PruneStorageRetention(context.Background(), app.Config, app.DB, StorageRetentionPruneOptions{
		DryRun: false,
		Now:    func() time.Time { return evalNow },
	})
	if err != nil {
		t.Fatalf("execute prune failed: %v", err)
	}
	if execReport.DryRun || execReport.PrunedDrafts != 1 || execReport.PrunedDetails != 1 ||
		execReport.PurgedFiles != 2 || execReport.ReclaimedBytes != int64(len(draftData)+len(oldFileData)) ||
		execReport.ProtectedInflightCount < 1 || execReport.SkippedUnverifiedTimeCount < 1 {
		t.Fatalf("unexpected execute report: %+v", execReport)
	}

	// Verify physical files removed for expired draft and 185d file.
	if _, err := os.Stat(filepath.Join(storageDir, draftKey)); !os.IsNotExist(err) {
		t.Fatalf("expected expired draft file to be removed, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(storageDir, oldFileKey)); !os.IsNotExist(err) {
		t.Fatalf("expected 185d original file to be removed, err=%v", err)
	}

	// Verify old draft workspace deleted, fresh draft & bound task & recent done & legacy unverified preserved.
	var count int64
	app.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", "task-draft-old").Count(&count)
	if count != 0 {
		t.Fatalf("expected task-draft-old deleted, count=%d", count)
	}
	for _, kept := range []string{"task-draft-fresh", "task-draft-bound", "task-recent-done", "task-legacy-notime", "task-old-done"} {
		app.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", kept).Count(&count)
		if count != 1 {
			t.Fatalf("expected %s preserved, count=%d", kept, count)
		}
	}

	// Verify 185d task: summary byte-identical, payload compact placeholder, read returns retention_state=DETAIL_PRUNED.
	reqRead := httptest.NewRequest(http.MethodGet, "/api/core/v1/service-task-workspaces/P4/"+appID+"/"+brandID+"/tasks/task-old-done", nil)
	reqRead.Header.Set("Authorization", "Bearer "+wsBearer)
	recRead := httptest.NewRecorder()
	app.ServeHTTP(recRead, reqRead)
	if recRead.Code != http.StatusOK {
		t.Fatalf("read pruned workspace status=%d body=%s", recRead.Code, recRead.Body.String())
	}
	var env struct {
		Revision       int64           `json:"revision"`
		Summary        json.RawMessage `json:"summary"`
		Payload        map[string]any  `json:"payload"`
		RetentionState string          `json:"retention_state"`
	}
	if err := json.Unmarshal(recRead.Body.Bytes(), &env); err != nil {
		t.Fatal(err)
	}
	if string(env.Summary) != permanentSummary {
		t.Fatalf("permanent summary altered: got %s want %s", string(env.Summary), permanentSummary)
	}
	if env.RetentionState != WorkspaceRetentionDetailPruned || env.Payload["retention_state"] != WorkspaceRetentionDetailPruned || env.Payload["summary_preserved"] != true {
		t.Fatalf("unexpected pruned envelope: %+v", env)
	}

	if !basePlatformDelivery {
		// Replace on pruned workspace must return 409 TASK_WORKSPACE_RETENTION_PRUNED.
		replaceBody, _ := json.Marshal(map[string]any{
			"expected_revision": env.Revision,
			"payload":           map[string]any{"task": map[string]any{"state": "COMPLETED"}},
			"summary":           json.RawMessage(permanentSummary),
		})
		reqReplace := httptest.NewRequest(http.MethodPut, "/api/core/v1/service-task-workspaces/P4/"+appID+"/"+brandID+"/tasks/task-old-done", bytes.NewReader(replaceBody))
		reqReplace.Header.Set("Authorization", "Bearer "+wsBearer)
		reqReplace.Header.Set("Content-Type", "application/json")
		recReplace := httptest.NewRecorder()
		app.ServeHTTP(recReplace, reqReplace)
		if recReplace.Code != http.StatusConflict || !bytes.Contains(recReplace.Body.Bytes(), []byte("TASK_WORKSPACE_RETENTION_PRUNED")) {
			t.Fatalf("expected 409 TASK_WORKSPACE_RETENTION_PRUNED, got %d body=%s", recReplace.Code, recReplace.Body.String())
		}
	}

	// Verify FileRecord metadata row preserved, authorized download returns 410 FILE_RETENTION_EXPIRED, unauthorized outsider gets 403/404.
	var fileRow FileRecord
	if err := app.DB.First(&fileRow, "id = ?", "file-old-done").Error; err != nil {
		t.Fatalf("expected FileRecord metadata preserved: %v", err)
	}

	// Authorized metadata read shows retention_state=PURGED.
	reqMeta := httptest.NewRequest(http.MethodGet, "/api/core/v1/files/file-old-done/metadata?brand_id="+brandID, nil)
	reqMeta.Header.Set("X-Synthetic-Identity", owner)
	recMeta := httptest.NewRecorder()
	app.ServeHTTP(recMeta, reqMeta)
	if recMeta.Code != http.StatusOK || !bytes.Contains(recMeta.Body.Bytes(), []byte(`"retention_state":"PURGED"`)) {
		t.Fatalf("expected metadata 200 with retention_state=PURGED, got %d body=%s", recMeta.Code, recMeta.Body.String())
	}

	// Authorized download authorization returns 410 FILE_RETENTION_EXPIRED.
	dlBody := `{"brand_id":"` + brandID + `","operation":"DOWNLOAD","reason":"historical-audit-check"}`
	reqAuth := httptest.NewRequest(http.MethodPost, "/api/core/v1/files/file-old-done/access-authorizations", bytes.NewBufferString(dlBody))
	reqAuth.Header.Set("X-Synthetic-Identity", owner)
	reqAuth.Header.Set("Content-Type", "application/json")
	reqAuth.Header.Set("Idempotency-Key", "idem-dl-410")
	recAuth := httptest.NewRecorder()
	app.ServeHTTP(recAuth, reqAuth)
	if recAuth.Code != http.StatusGone || !bytes.Contains(recAuth.Body.Bytes(), []byte("FILE_RETENTION_EXPIRED")) {
		t.Fatalf("expected 410 FILE_RETENTION_EXPIRED for owner, got %d body=%s", recAuth.Code, recAuth.Body.String())
	}

	// Unauthorized outsider must receive 403 or 404, NEVER 410 or FILE_RETENTION_EXPIRED!
	reqOut := httptest.NewRequest(http.MethodPost, "/api/core/v1/files/file-old-done/access-authorizations", bytes.NewBufferString(dlBody))
	reqOut.Header.Set("X-Synthetic-Identity", outsider)
	reqOut.Header.Set("Content-Type", "application/json")
	reqOut.Header.Set("Idempotency-Key", "idem-dl-outsider")
	recOut := httptest.NewRecorder()
	app.ServeHTTP(recOut, reqOut)
	if (recOut.Code != http.StatusForbidden && recOut.Code != http.StatusNotFound) ||
		bytes.Contains(recOut.Body.Bytes(), []byte("FILE_RETENTION_EXPIRED")) {
		t.Fatalf("expected 403/404 without FILE_RETENTION_EXPIRED leak for unauthorized outsider, got %d body=%s", recOut.Code, recOut.Body.String())
	}

	// Second execute run is strictly idempotent.
	secondReport, err := PruneStorageRetention(context.Background(), app.Config, app.DB, StorageRetentionPruneOptions{
		DryRun: false,
		Now:    func() time.Time { return evalNow },
	})
	if err != nil {
		t.Fatalf("second prune failed: %v", err)
	}
	if secondReport.PrunedDrafts != 0 || secondReport.PrunedDetails != 0 || secondReport.PurgedFiles != 0 {
		t.Fatalf("expected idempotent second run with 0 changes, got %+v", secondReport)
	}
}
'''

PYTHON_P4_RETENTION_TEST = r'''
import httpx
import pytest
from fastapi import HTTPException

from platform_task_workspace import TaskWorkspaceClient
from p4.core_files import FileArchiveError
from p4.core_service_files import CoreServiceFileTransport
from p4.workspace_store import (
    CoreWorkspaceStore,
    DEFAULT_DETAIL_FILE_RETENTION_DAYS,
    DEFAULT_DRAFT_RETENTION_DAYS,
    FILE_RETENTION_EXPIRED_CODE,
    RETENTION_STATE_DETAIL_PRUNED,
    ReviewFileGateway,
)


def test_p4_retention_constants_and_pruned_workspace_compat():
    assert DEFAULT_DRAFT_RETENTION_DAYS == 3
    assert DEFAULT_DETAIL_FILE_RETENTION_DAYS == 180
    assert RETENTION_STATE_DETAIL_PRUNED == "DETAIL_PRUNED"
    assert FILE_RETENTION_EXPIRED_CODE == "FILE_RETENTION_EXPIRED"

    pruned_doc = {
        "task_id": "t-180d",
        "employee_id": "emp-1",
        "idempotency_key": "idem-1",
        "request_sha256": "a" * 64,
        "revision": 7,
        "retention_state": "DETAIL_PRUNED",
        "detail_pruned_at": "2027-06-15T12:00:00Z",
        "payload": {
            "retention_state": "DETAIL_PRUNED",
            "pruned_at": "2027-06-15T12:00:00Z",
            "retention_days": 180,
            "summary_preserved": True,
        },
        "summary": {
            "task_id": "t-180d",
            "employee_id": "emp-1",
            "brand_id": "brand-x",
            "application_id": "app-x",
            "state": "COMPLETED",
            "conclusion": "MATCH",
        },
    }

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path.endswith("/tasks/t-180d"):
            return httpx.Response(200, json=pruned_doc)
        return httpx.Response(404, json={"error": {"code": "RESOURCE_NOT_FOUND"}})

    http_client = httpx.Client(
        base_url="https://core.example.invalid",
        transport=httpx.MockTransport(handler),
    )
    ws_client = TaskWorkspaceClient(http_client, "P4", "app-x", "brand-x", lambda: "secret-1")
    store = CoreWorkspaceStore({("brand-x", "app-x"): ws_client})

    task = store.get("t-180d", scope=("brand-x", "app-x"))
    assert task["task_id"] == "t-180d"
    assert task["state"] == "COMPLETED"
    assert task["conclusion"] == "MATCH"
    assert task["retention_state"] == "DETAIL_PRUNED"
    assert task["detail_pruned_at"] == "2027-06-15T12:00:00Z"

    with pytest.raises(HTTPException) as exc:
        store.mutate("t-180d", scope=("brand-x", "app-x"), transition=lambda d: d.__setitem__("state", "FAILED"))
    assert exc.value.status_code == 409
    assert exc.value.detail == "TASK_WORKSPACE_RETENTION_PRUNED"


def test_p4_file_gateway_maps_410_file_retention_expired():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(410, json={"error": {"code": "FILE_RETENTION_EXPIRED"}})

    transport = CoreServiceFileTransport(
        "https://core.example.invalid",
        lambda: "bearer-secret",
        transport=httpx.MockTransport(handler),
    )
    gateway = ReviewFileGateway(transport)
    task = {
        "task_id": "t-180d",
        "brand_id": "brand-x",
        "application_id": "app-x",
        "employee_id": "emp-1",
    }
    with pytest.raises(FileArchiveError) as exc:
        gateway.download_original(task, operation_id="op-1", expected_size=12, expected_sha256="b" * 64)
    assert str(exc.value) == "FILE_RETENTION_EXPIRED"
'''


def resolve_go_executable() -> str:
    env_go = os.environ.get("GO_EXE", "").strip()
    if env_go and Path(env_go).is_file():
        return env_go
    found = shutil.which("go")
    if found:
        return found
    for root in (
        Path.home() / "sdk",
        Path.home() / "go" / "pkg" / "mod" / "golang.org",
    ):
        if root.is_dir():
            candidates = sorted(
                list(root.glob("go*/bin/go*")) + list(root.glob("toolchain*/bin/go*")),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )
            for cand in candidates:
                if cand.is_file() and cand.name in ("go", "go.exe"):
                    return str(cand)
    raise AssertionError("Unable to locate Go executable (checked GO_EXE, PATH, ~/sdk, ~/go/pkg/mod)")


def _has_p4_runtime_deps(python_exe: str) -> bool:
    probe = subprocess.run(
        [python_exe, "-c", "import fastapi, httpx, pydantic, pytest"],
        capture_output=True,
        text=True,
    )
    return probe.returncode == 0


def resolve_p4_python() -> str:
    override = os.environ.get("P4_ACCEPTANCE_PYTHON", "").strip()
    if override and Path(override).is_file() and _has_p4_runtime_deps(override):
        return override
    if _has_p4_runtime_deps(sys.executable):
        return sys.executable
    req_hash = hashlib.sha256(REQUIREMENTS_CI.read_bytes()).hexdigest()[:12]
    venv_dir = Path(tempfile.gettempdir()) / f"ops-p4-acceptance-venv-{req_hash}"
    venv_python = venv_dir / ("Scripts" if os.name == "nt" else "bin") / ("python.exe" if os.name == "nt" else "python")
    if not (venv_python.is_file() and _has_p4_runtime_deps(str(venv_python))):
        subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True)
        subprocess.run(
            [str(venv_python), "-m", "pip", "install", "--disable-pip-version-check", "--quiet", "-r", str(REQUIREMENTS_CI)],
            check=True,
        )
    if not _has_p4_runtime_deps(str(venv_python)):
        raise RuntimeError(f"Failed to prepare P4 acceptance Python environment at {venv_python}")
    return str(venv_python)


class TestREQ2026122506StorageRetention(unittest.TestCase):
    def test_zero_brand_and_required_files(self) -> None:
        token_re = re.compile(r"\b(" + "|".join(FORBIDDEN_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in NEW_FILES_TO_CHECK:
            self.assertTrue(path.is_file(), f"Missing required file: {path.relative_to(REPO_ROOT).as_posix()}")
            content = path.read_text(encoding="utf-8")
            match = token_re.search(content)
            self.assertIsNone(
                match,
                f"Forbidden brand token {match.group(0) if match else ''} found in {path.relative_to(REPO_ROOT).as_posix()}",
            )

    def test_go_storage_retention_acceptance_default_and_baseplatform(self) -> None:
        go_exe = resolve_go_executable()
        with tempfile.TemporaryDirectory(prefix="req2026122506-go-") as tmp:
            backend_copy = Path(tmp) / "backend"
            shutil.copytree(
                BACKEND_DIR,
                backend_copy,
                ignore=shutil.ignore_patterns("dist", ".git"),
            )
            test_file = backend_copy / "internal" / "core" / "req_20261225_06_acceptance_test.go"
            test_file.write_text(GO_ACCEPTANCE_TEST_SOURCE, encoding="utf-8")

            env = os.environ.copy()
            env.setdefault("GOWORK", "off")
            if env.get("GOTOOLCHAIN", "") == "":
                env["GOTOOLCHAIN"] = "local"

            for mode_name, extra_args in (
                ("default", []),
                ("baseplatform", ["-tags=baseplatform"]),
            ):
                cmd = [
                    go_exe,
                    "test",
                    "-mod=readonly",
                    *extra_args,
                    "-count=1",
                    "-v",
                    "-run",
                    "^TestAcceptanceREQ2026122506",
                    "./internal/core",
                ]
                proc = subprocess.run(
                    cmd,
                    cwd=backend_copy,
                    env=env,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=300,
                )
                if proc.returncode != 0:
                    self.fail(
                        f"Go retention acceptance tests failed in {mode_name} mode (exit {proc.returncode}):\n"
                        f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                    )

    def test_p4_python_retention_compat(self) -> None:
        python_exe = resolve_p4_python()
        with tempfile.TemporaryDirectory(prefix="req2026122506-p4-") as tmp:
            test_path = Path(tmp) / "test_p4_retention_acceptance.py"
            test_path.write_text(PYTHON_P4_RETENTION_TEST, encoding="utf-8")
            env = os.environ.copy()
            existing = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = str(FUNCTIONS_DIR) + (os.pathsep + existing if existing else "")
            proc = subprocess.run(
                [python_exe, "-m", "pytest", "-q", "--rootdir", tmp, str(test_path)],
                cwd=tmp,
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
            if proc.returncode != 0:
                self.fail(
                    f"P4 retention acceptance test failed (exit {proc.returncode}):\n"
                    f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                )


if __name__ == "__main__":
    unittest.main()
