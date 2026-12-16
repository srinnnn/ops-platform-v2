package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Use the current user's DPAPI context, never CRYPTPROTECT_LOCAL_MACHINE.
func dpapi(data []byte, protect bool) ([]byte, error) {
	in := windows.DataBlob{Data: &data[0], Size: uint32(len(data))}
	var out windows.DataBlob
	var err error
	if protect {
		err = windows.CryptProtectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	} else {
		err = windows.CryptUnprotectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	buf := unsafe.Slice(out.Data, out.Size)
	defer clear(buf)
	return bytes.Clone(buf), nil
}

// Pass identifiers via stdin. Keep command lines inside the local query and
// return only boot timestamps. A later hybrid start may reuse this kernel.
const inspectionScript = `
$ErrorActionPreference = 'Stop'
$task = [Console]::ReadLine()
$execution = [Console]::ReadLine()
if (!$task -or !$execution) { exit 1 }
$os = @(Get-CimInstance -ClassName Win32_OperatingSystem -Property LastBootUpTime)
if ($os.Count -ne 1) { exit 1 }
$boot = $os[0].LastBootUpTime
$filter = @{
    LogName = 'System'
    ProviderName = 'Microsoft-Windows-Kernel-Boot'
    Id = 27
    StartTime = $boot.AddMinutes(-2)
    EndTime = $boot.AddMinutes(2)
}
$full = @(Get-WinEvent -FilterHashtable $filter | Where-Object {
    $data = ([xml]$_.ToXml()).Event.EventData.Data
    $data.Name -eq 'BootType' -and $data.InnerText -match '^(0x)?0+$'
})
if ($full.Count -ne 1) { exit 1 }
$self = $false
foreach ($p in (Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,CommandLine)) {
    if (!$p.Name) { exit 1 }
    if ([string]::IsNullOrWhiteSpace($p.CommandLine)) {
        if ($p.Name -match '^(agent|pythonw?([0-9.]+)?)\.exe$') { exit 1 }
        continue
    }
    if ($p.ProcessId -eq $PID) { $self = $true }
    $line = [Uri]::UnescapeDataString($p.CommandLine)
    if ($line -match $task -or $line -match $execution) { exit 2 }
}
if (!$self) { exit 1 }
[Console]::WriteLine($boot.ToUniversalTime().ToString('o'))
[Console]::WriteLine($full[0].TimeCreated.ToUniversalTime().ToString('o'))
`

type bootEvidence struct {
	kernel, full time.Time
}

var errHost = errors.New("无法核实本机完整开机记录或相关进程，未签名")

func inspectHost(b binding) (bootEvidence, error) {
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return bootEvidence{}, errHost
	}
	home := filepath.Join(system, "WindowsPowerShell", "v1.0")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(home, "powershell.exe"), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", inspectionScript)
	cmd.Dir = home
	cmd.Env = append(os.Environ(), "PSModulePath="+filepath.Join(home, "Modules"))
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Stdin = strings.NewReader(b.Task + "\n" + b.Execution + "\n")
	cmd.Stderr = io.Discard
	out, err := cmd.Output()
	if err != nil {
		if cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 2 {
			return bootEvidence{}, errors.New("检测到关联任务或执行进程，未签名")
		}
		return bootEvidence{}, errHost
	}
	times := strings.Fields(string(out))
	if len(times) != 2 {
		return bootEvidence{}, errHost
	}
	kernel, kerr := parseUTC(times[0])
	event, eerr := parseUTC(times[1])
	if kerr != nil || eerr != nil {
		return bootEvidence{}, errHost
	}
	return bootEvidence{kernel, event}, nil
}
