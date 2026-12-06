package core

import "testing"

func TestOnlyRegisteredRapidoServiceArtifactsBecomePrivate(t *testing.T) {
	s := SharedTaskScope{ModuleID: "P4", BrandID: rapidoSITBrand, ApplicationID: rapidoSITApplication, TaskID: "task"}
	access := serviceArchiveAccess{scope: s, receiptScope: serviceArchiveScope}
	app := &App{}
	original := serviceArchiveInput{Scope: s, Role: "original", Filename: "rapido-standard.json"}
	if _, err := app.archiveFileLineage(access, original); err == nil {
		t.Fatal("a disabled Shanghai workspace accepted an unprotected service artifact")
	}
	app.Config.SharedWorkload = &SharedWorkloadConfig{RapidoCollection: &ReviewPilotScope{s.BrandID, s.ApplicationID}}
	for _, in := range []serviceArchiveInput{original, {Scope: s, Role: "result", Filename: "rapido-review.json"}} {
		lineage, err := app.archiveFileLineage(access, in)
		if err != nil || !(FileRecord{LineageID: lineage}).privateRapidoFile() {
			t.Fatal("missing owner-only policy", err)
		}
	}
	other := original
	other.Role = "result"
	if _, err := app.archiveFileLineage(access, other); err == nil {
		t.Fatal("unexpected artifact role and name accepted")
	}
	other = original
	other.Scope.BrandID = "other-brand"
	access.scope = other.Scope
	lineage, err := app.archiveFileLineage(access, other)
	if err != nil || (FileRecord{LineageID: lineage}).privateRapidoFile() {
		t.Fatal("wrong brand's existing file policy changed")
	}
}

func TestRapidoHistoryOwnerAndCurrentViewApplyToEveryFileEntry(t *testing.T) {
	a, brand := fileTestApp(t)
	// Leave both employees able to download ordinary files even after we revoke view.
	mgAllow(t, a, brand, 1, nil, []string{"file.download", "file.metadata.read"})
	view := mgAllow(t, a, brand, 2, nil, []string{"view"})
	raw := fileTestUpload(t, a, brand, "rapido-standard.json", "synthetic input", "", 201)
	id := raw["file_id"].(string)
	base := "/files/" + id
	body := map[string]any{"brand_id": brand, "operation": "DOWNLOAD", "reason": "synthetic"}
	query := "?brand_id=" + brand
	fileGet(t, a, "/api/core/v1"+base+"/metadata"+query, "user", 200)
	ordinary := mgRequest(t, a, "POST", base+"/access-authorizations", "admin", newID(), body, 201)
	if err := a.DB.Model(&FileRecord{}).Where("id = ?", id).Updates(map[string]any{
		"lineage_id": rapidoTaskFileLineage + newID(), "created_by": "user", "task_id": "synthetic-task",
	}).Error; err != nil {
		t.Fatal(err)
	}
	fileGet(t, a, "/api/core/v1"+base+"/metadata"+query, "admin", 404)
	mgRequest(t, a, "POST", base+"/access-authorizations", "admin", newID(), body, 404)
	fileGet(t, a, "/api/core/v1"+base+"/content"+query+"&authorization_id="+ordinary["authorization_id"].(string), "admin", 404)
	fileTestUpload(t, a, brand, "other.txt", "other bytes", id, 404)
	fileGet(t, a, "/api/core/v1"+base+"/metadata"+query, "user", 200)
	fileGet(t, a, "/api/core/v1"+base+"/metadata?brand_id=another", "user", 404)
	ticket := mgRequest(t, a, "POST", base+"/access-authorizations", "user", newID(), body, 201)
	content := "/api/core/v1" + base + "/content" + query + "&authorization_id=" + ticket["authorization_id"].(string)
	if string(fileGet(t, a, content, "user", 200)) != "synthetic input" {
		t.Fatal("unexpected owner content")
	}
	mgWrite(t, a, "POST", "/employees/user/grants/"+view["grant_id"].(string)+"/revoke", map[string]any{
		"brand_id": brand, "expected_revision": 1, "reason": "revoke only task view",
	}, 200)
	fileGet(t, a, content, "user", 403)
	fileGet(t, a, "/api/core/v1"+base+"/metadata"+query, "user", 403)
	mgRequest(t, a, "POST", base+"/access-authorizations", "user", newID(), body, 403)
	other := fileTestUpload(t, a, brand, "rapido-standard.json", "ordinary upload", "", 201)["file_id"].(string)
	fileGet(t, a, "/api/core/v1/files/"+other+"/metadata"+query, "user", 200)
	mgRequest(t, a, "POST", "/files/"+other+"/access-authorizations", "user", newID(), body, 201)
}
