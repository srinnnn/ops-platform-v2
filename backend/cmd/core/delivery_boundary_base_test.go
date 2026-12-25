//go:build baseplatform

package main

import "testing"

func TestBaseDeliveryStoreTLSNeverStarts(t *testing.T) {
	t.Setenv("OPS_BAPE_SHOPS_TLS_DIR", "")
	closeFn, err := serveBAPEShopsTLS(nil, nil, &beeReleaseStartup{}, nil)
	if err != nil || closeFn == nil {
		t.Fatalf("empty config: %v", err)
	}
	closeFn()
	t.Setenv("OPS_BAPE_SHOPS_TLS_DIR", "synthetic-invalid")
	if _, err = serveBAPEShopsTLS(nil, nil, &beeReleaseStartup{}, nil); err == nil || err.Error() != "BASE_PLATFORM_BAPE_TLS_FORBIDDEN" {
		t.Fatalf("configured: %v", err)
	}
}

func TestBaseDeliveryRejectsBusinessCommands(t *testing.T) {
	for _, command := range []string{"migrate-fixture-report-rules", "publish-fixture-report-rules", "import-field-dictionary", "publish-field-dictionary"} {
		if err := run([]string{"-command", command}); err == nil || err.Error() != "BASE_PLATFORM_BUSINESS_COMMAND_FORBIDDEN" {
			t.Fatalf("%s: %v", command, err)
		}
	}
}

func TestBaseDeliveryRejectsAutomaticReleaseMutations(t *testing.T) {
	for _, tc := range []struct {
		release        beeReleaseStartup
		request, admin string
	}{
		{request: "pending"}, {admin: "pending"},
		{release: beeReleaseStartup{renewal: "pending"}},
		{release: beeReleaseStartup{workstationSchema: "pending"}},
	} {
		if tc.release.validateBaseAutomaticRelease(tc.request, tc.admin) == nil {
			t.Fatal("automatic mutation accepted")
		}
	}
	if err := (beeReleaseStartup{}).validateBaseAutomaticRelease("", ""); err != nil {
		t.Fatal(err)
	}
}

func TestBaseDeliveryRejectsWorkspaceActivation(t *testing.T) {
	for _, input := range []beeReleaseStartup{
		{workspaceMode: workspaceBridge},
		{workspaceMode: workspaceActive},
		{workspaceMode: workspacePilotActive},
		{workspaceMode: workspacePortableActive},
		{workspaceActivation: "fixture"},
	} {
		if err := input.validateWorkspaceRequest(false); err == nil {
			t.Fatalf("historical workspace request accepted: %#v", input)
		}
	}
	if err := (beeReleaseStartup{}).validateWorkspaceRequest(false); err != nil {
		t.Fatalf("base startup was rejected: %v", err)
	}
}
