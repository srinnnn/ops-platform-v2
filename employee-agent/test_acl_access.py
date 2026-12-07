"""Windows Authz what-if checks for the actual synthetic Chrome directory ACL."""
import base64
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from browser_control import BrowserControl
from private_data import ensure_private_data_dir, _trusted_powershell

_CHECK = r'''
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
public static class OpsAuthzCheck {
    [StructLayout(LayoutKind.Sequential)] struct Luid { public uint Low; public int High; }
    [StructLayout(LayoutKind.Sequential)] struct SidAttr { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct Request { public uint Access; public IntPtr Self; public IntPtr Types; public uint Count; public IntPtr Arguments; }
    [StructLayout(LayoutKind.Sequential)] struct Reply { public uint Count; public IntPtr Granted; public IntPtr Sacl; public IntPtr Error; }
    [DllImport("authz.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool AuthzInitializeResourceManager(uint flags, IntPtr a, IntPtr b, IntPtr c, string name, out IntPtr rm);
    [DllImport("authz.dll", SetLastError=true)] static extern bool AuthzInitializeContextFromSid(uint flags, IntPtr sid, IntPtr rm, IntPtr expires, Luid id, IntPtr dynamicGroups, out IntPtr ctx);
    [DllImport("authz.dll", SetLastError=true)] static extern bool AuthzSetAppContainerInformation(IntPtr ctx, IntPtr container, uint count, ref SidAttr capabilities);
    [DllImport("authz.dll", SetLastError=true)] static extern bool AuthzAccessCheck(uint flags, IntPtr ctx, ref Request request, IntPtr audit, byte[] sd, IntPtr optional, uint count, ref Reply reply, IntPtr results);
    [DllImport("authz.dll")] static extern bool AuthzFreeContext(IntPtr ctx);
    [DllImport("authz.dll")] static extern bool AuthzFreeResourceManager(IntPtr rm);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool ConvertStringSidToSid(string text, out IntPtr sid);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
    static void Check(bool ok) { if (!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    public static uint Evaluate(string user, string sddl, bool appcontainer, uint desired) {
        IntPtr rm=IntPtr.Zero, ctx=IntPtr.Zero, userSid=IntPtr.Zero, appSid=IntPtr.Zero, capSid=IntPtr.Zero;
        IntPtr granted=IntPtr.Zero, error=IntPtr.Zero;
        try {
            Check(ConvertStringSidToSid(user,out userSid));
            Check(AuthzInitializeResourceManager(1,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,null,out rm));
            Check(AuthzInitializeContextFromSid(2,userSid,rm,IntPtr.Zero,new Luid(),IntPtr.Zero,out ctx));
            if (appcontainer) {
                Check(ConvertStringSidToSid("S-1-15-2-1",out appSid));
                Check(ConvertStringSidToSid("S-1-15-3-1024-1653277547-598600573-1504598449-2187120098-1115546814-1860042162-2924348907-3700367812",out capSid));
                SidAttr cap=new SidAttr { Sid=capSid, Attributes=4 };
                Check(AuthzSetAppContainerInformation(ctx,appSid,1,ref cap));
            }
            var desc=new RawSecurityDescriptor(sddl); byte[] bytes=new byte[desc.BinaryLength]; desc.GetBinaryForm(bytes,0);
            granted=Marshal.AllocHGlobal(4); error=Marshal.AllocHGlobal(4);
            Request request=new Request { Access=desired }; Reply reply=new Reply { Count=1, Granted=granted, Error=error };
            Check(AuthzAccessCheck(0,ctx,ref request,IntPtr.Zero,bytes,IntPtr.Zero,0,ref reply,IntPtr.Zero));
            return (uint)Marshal.ReadInt32(error);
        } finally {
            if(granted!=IntPtr.Zero) Marshal.FreeHGlobal(granted); if(error!=IntPtr.Zero) Marshal.FreeHGlobal(error);
            if(ctx!=IntPtr.Zero) AuthzFreeContext(ctx); if(rm!=IntPtr.Zero) AuthzFreeResourceManager(rm);
            if(userSid!=IntPtr.Zero) LocalFree(userSid); if(appSid!=IntPtr.Zero) LocalFree(appSid); if(capSid!=IntPtr.Zero) LocalFree(capSid);
        }
    }
}
'@
$path = $env:OPS_AUTHZ_NETWORK
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$other = 'S-1-5-21-111111111-222222222-333333333-1234'
$results = @{}
foreach ($item in @(@('directory',$path),@('cookie',(Join-Path $path 'Cookies')))) {
    $acl = if ($item[0] -eq 'directory') { [IO.Directory]::GetAccessControl($item[1]) } else { [IO.File]::GetAccessControl($item[1]) }
    $sddl = $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::All)
    foreach ($right in @(1,2,65536)) {
        $results[$item[0]+'_'+$right] = @([OpsAuthzCheck]::Evaluate($owner,$sddl,$false,$right), [OpsAuthzCheck]::Evaluate($owner,$sddl,$true,$right), [OpsAuthzCheck]::Evaluate($other,$sddl,$false,$right), [OpsAuthzCheck]::Evaluate($other,$sddl,$true,$right))
    }
}
[Console]::Out.Write(($results | ConvertTo-Json -Compress))
'''


class AuthzTests(unittest.TestCase):
    def test_synthetic_other_user_with_chrome_capability_is_denied(self):
        import json
        with tempfile.TemporaryDirectory() as folder:
            data = ensure_private_data_dir(Path(folder) / "data")
            browser = BrowserControl(data, headless=True)
            try:
                browser.start().new_page().set_content("<title>synthetic</title>")
            finally:
                browser.close()
            env = dict(os.environ, OPS_AUTHZ_NETWORK=str(data / "browser-profile" / "Default" / "Network"))
            result = subprocess.run([_trusted_powershell(), "-NoProfile", "-NonInteractive", "-EncodedCommand",
                                     base64.b64encode(_CHECK.encode("utf-16le")).decode("ascii")],
                                    env=env, capture_output=True, timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
            self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
            checks = json.loads(result.stdout)
            self.assertEqual(set(checks), {f"{kind}_{right}" for kind in ("directory", "cookie") for right in (1, 2, 65536)})
            for name, access in checks.items():
                self.assertEqual(access, [0, 0, 5, 5], name)
